import type { Core } from '../core.ts';
import { parseJson } from '../db/database.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { dateInTz, isValidDateStr, nowIso } from '../lib/time.ts';
import { createActiveTextProvider } from '../providers/text/index.ts';
import type {
  ExtractedCandidate,
  FieldSource,
  PersonRef,
  SourceSegment,
} from '../providers/text/types.ts';
import { requireMeetingAccess } from './access.ts';
import type { SessionUser } from './directory.ts';
import type { CandidateRow, ExtractionRunRow, MaterialRow, MeetingRow, SegmentRow } from './rows.ts';

export interface FieldError {
  field: string;
  message: string;
}

export interface StoredSourceQuote {
  quote: string;
  segmentId?: string;
  segmentSeq?: number;
  startMs?: number;
  endMs?: number;
}

const CHUNK_CHARS = 1800;
const SLICE_CHARS = 1500;

function normalizeKey(s: string): string {
  return s.replace(/\s+/g, '').replace(/[，,。.；;：:、！!？?\-—_]/g, '').toLowerCase();
}

export class ExtractionService {
  core: Core;

  constructor(core: Core) {
    this.core = core;
  }

  enqueueExtraction(meetingId: string, materialId: string): ExtractionRunRow {
    const id = newId('ex');
    const now = nowIso(this.core.now());
    this.core.db.tx(() => {
      this.core.db.run(
        "INSERT INTO extraction_runs(id, meeting_id, material_id, status, provider, created_at) VALUES(?, ?, ?, 'pending', ?, ?)",
        id,
        meetingId,
        materialId,
        `${this.core.settings.getText().mode}`,
        now,
      );
      this.core.jobs.enqueue(
        'extract',
        { runId: id, meetingId, materialId },
        { dedupeKey: `extract:${id}`, maxAttempts: this.core.config.extractMaxAttempts },
      );
    });
    return this.getRun(id);
  }

  retryExtraction(user: SessionUser, materialId: string): ExtractionRunRow {
    const mat = this.core.db.get<MaterialRow>('SELECT * FROM materials WHERE id = ?', materialId);
    if (!mat) throw notFound('资料不存在');
    requireMeetingAccess(this.core, user, mat.meeting_id, { organizerOnly: true });
    if (mat.status !== 'ready') throw conflict('资料尚未处理完成，无法提取');
    const segCount = this.core.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM transcript_segments WHERE material_id = ?', materialId)?.c ?? 0;
    if (segCount === 0) throw badRequest('该资料没有可提取的文本');
    const pendingRun = this.core.db.get<ExtractionRunRow>(
      "SELECT * FROM extraction_runs WHERE material_id = ? AND status IN ('pending','running') ORDER BY created_at DESC LIMIT 1",
      materialId,
    );
    if (pendingRun) throw conflict('该资料正在提取中', 'in_progress');
    this.core.audit(user.id, 'extraction.retry', 'material', materialId, {});
    return this.enqueueExtraction(mat.meeting_id, materialId);
  }

  getRun(runId: string): ExtractionRunRow {
    const r = this.core.db.get<ExtractionRunRow>('SELECT * FROM extraction_runs WHERE id = ?', runId);
    if (!r) throw notFound('提取任务不存在');
    return r;
  }

  markRunAttemptError(runId: string, message: string, final: boolean): void {
    const now = nowIso(this.core.now());
    this.core.db.run(
      'UPDATE extraction_runs SET status = ?, error_message = ?, finished_at = ? WHERE id = ?',
      final ? 'failed' : 'pending',
      message.slice(0, 500),
      final ? now : null,
      runId,
    );
  }

  private buildChunks(segments: SegmentRow[]): SourceSegment[][] {
    const expanded: SourceSegment[] = [];
    for (const s of segments) {
      if (!s.text.trim()) continue;
      const base: SourceSegment = {
        id: s.id,
        seq: s.seq,
        startMs: s.start_ms,
        endMs: s.end_ms,
        speakerKey: s.speaker_key,
        speakerLabel: s.speaker_label,
        displayName: s.display_name,
        assignedUserId: s.assigned_user_id,
        text: s.text,
      };
      if (s.text.length <= CHUNK_CHARS) {
        expanded.push(base);
      } else {
        for (let offset = 0; offset < s.text.length; offset += SLICE_CHARS) {
          expanded.push({ ...base, text: s.text.slice(offset, offset + SLICE_CHARS) });
        }
      }
    }
    const chunks: SourceSegment[][] = [];
    let cur: SourceSegment[] = [];
    let len = 0;
    for (const seg of expanded) {
      if (cur.length > 0 && len + seg.text.length > CHUNK_CHARS) {
        chunks.push(cur);
        cur = [];
        len = 0;
      }
      cur.push(seg);
      len += seg.text.length;
    }
    if (cur.length > 0) chunks.push(cur);
    return chunks;
  }

  async runExtraction(runId: string, jobAttempt: number): Promise<void> {
    const run = this.getRun(runId);
    if (run.status === 'done') return;
    const meeting = this.core.db.get<MeetingRow>('SELECT * FROM meetings WHERE id = ?', run.meeting_id);
    const material = this.core.db.get<MaterialRow>('SELECT * FROM materials WHERE id = ?', run.material_id);
    if (!meeting || !material) throw new Error('会议或资料不存在');
    const tz = this.core.settings.getOrg().timezone;
    const meetingDate = dateInTz(meeting.started_at, tz);
    const segments = this.core.db.all<SegmentRow>('SELECT * FROM transcript_segments WHERE material_id = ? ORDER BY seq ASC, start_ms ASC', material.id);
    if (segments.length === 0) throw new Error('没有可提取的文本内容');

    const now = nowIso(this.core.now());
    this.core.db.run("UPDATE extraction_runs SET status = 'running', attempts = ?, error_message = NULL WHERE id = ?", jobAttempt, runId);
    const active = createActiveTextProvider(this.core);
    const members: PersonRef[] = this.core.db
      .all<{ id: string; display_name: string; username: string }>('SELECT id, display_name, username FROM users WHERE active = 1')
      .map((u) => ({ id: u.id, displayName: u.display_name, username: u.username }));
    const chunks = this.buildChunks(segments);
    const extractedAll: ExtractedCandidate[] = [];
    for (const chunk of chunks) {
      const items = await active.provider.extract({
        meetingTitle: meeting.title,
        meetingDate,
        timezone: tz,
        members,
        segments: chunk,
      });
      extractedAll.push(...items);
    }

    const existing = this.core.db.all<CandidateRow>(
      "SELECT * FROM candidates WHERE meeting_id = ? AND status IN ('draft','published')",
      meeting.id,
    );
    const seen = new Set(existing.map((c) => `${normalizeKey(c.title)}|${normalizeKey(c.requirement).slice(0, 200)}`));
    const maxSeq = this.core.db.get<{ m: number }>('SELECT COALESCE(MAX(seq), 0) AS m FROM candidates WHERE meeting_id = ?', meeting.id)?.m ?? 0;
    let seq = maxSeq;
    let inserted = 0;

    const segById = new Map(segments.map((s) => [s.id, s]));
    const segBySeq = new Map(segments.map((s) => [s.seq, s]));
    const validQuotesFor = (item: ExtractedCandidate): StoredSourceQuote[] => {
      const out: StoredSourceQuote[] = [];
      for (const q of item.sourceQuotes ?? []) {
        const quote = typeof q.quote === 'string' ? q.quote.trim() : '';
        if (quote.length < 2) continue;
        let candidates: SegmentRow[] = [];
        if (typeof q.segmentSeq === 'number') {
          const s = segBySeq.get(q.segmentSeq);
          if (s) candidates = [s];
        }
        if (candidates.length === 0 || !candidates[0].text.includes(quote)) {
          candidates = segments.filter((s) => s.text.includes(quote));
        }
        if (candidates.length === 0) {
          const norm = normalizeKey(quote);
          if (norm.length >= 2) candidates = segments.filter((s) => normalizeKey(s.text).includes(norm));
        }
        const seg = candidates[0];
        if (!seg) continue;
        if (out.some((x) => x.quote === quote.slice(0, 300) && x.segmentId === seg.id)) continue;
        out.push({
          quote: quote.slice(0, 300),
          segmentId: seg.id,
          segmentSeq: seg.seq,
          startMs: seg.start_ms,
          endMs: seg.end_ms,
        });
      }
      return out;
    };

    const prepared: Record<string, unknown>[] = [];
    for (const item of extractedAll) {
      const title = String(item.title ?? '').trim().slice(0, 200);
      const requirement = String(item.requirement ?? '').trim().slice(0, 4000);
      if (!title || !requirement) continue;
      const quotes = validQuotesFor(item);
      if (quotes.length === 0) continue; // hallucinated or unlocatable candidate is dropped
      const key = `${normalizeKey(title)}|${normalizeKey(requirement).slice(0, 200)}`;
      if (seen.has(key)) continue;
      seen.add(key);

      let ownerId: string | null = null;
      let ownerAmbiguous = item.ownerAmbiguous === true;
      let ownerNote = item.ownerNote ?? null;
      const ownerRaw = item.ownerName ?? null;
      if (!ownerAmbiguous && item.ownerName) {
        const matches = members.filter((m) => m.displayName === item.ownerName);
        if (matches.length === 1) {
          ownerId = matches[0].id;
          ownerNote = null;
        } else if (matches.length > 1) {
          ownerAmbiguous = true;
          ownerNote = `存在重名成员「${item.ownerName}」，需手动选择负责人`;
        } else {
          ownerNote = `原文提到的“${item.ownerName}”未匹配到系统成员，请手动指定负责人`;
        }
      }
      if (ownerAmbiguous && !ownerNote) ownerNote = '存在多名候选人，需手动确认负责人';

      const dueDate = item.dueDate && isValidDateStr(item.dueDate) ? item.dueDate : null;
      const dueRaw = item.dueRaw ?? null;
      const dueRelative = item.dueRelative === true;
      const criteria = Array.isArray(item.acceptanceCriteria)
        ? [...new Set(item.acceptanceCriteria.map((c) => String(c).trim()).filter((c) => c.length > 0))].slice(0, 12)
        : [];

      const fs: Record<string, FieldSource> = {};
      const srcFs = (item.fieldSources ?? {}) as Record<string, FieldSource>;
      fs.title = { ...(srcFs.title ?? {}), origin: 'original', quote: srcFs.title?.quote ?? quotes[0].quote, segmentSeq: quotes[0].segmentSeq };
      fs.requirement = { ...(srcFs.requirement ?? {}), origin: 'original', quote: srcFs.requirement?.quote ?? quotes[0].quote, segmentSeq: quotes[0].segmentSeq };
      if (ownerId) {
        fs.owner = {
          origin: srcFs.owner?.origin === 'ai' ? 'ai' : 'original',
          quote: srcFs.owner?.quote,
          segmentSeq: srcFs.owner?.segmentSeq,
          ...(srcFs.owner?.note ? { note: srcFs.owner.note } : {}),
        };
      } else {
        fs.owner = {
          origin: 'ai',
          note: ownerNote ?? '缺少负责人，请手动指定',
          segmentSeq: srcFs.owner?.segmentSeq ?? quotes[0].segmentSeq,
        };
      }
      if (dueDate) {
        fs.due_date = {
          origin: dueRaw ? (srcFs.due_date?.origin === 'manual' ? 'manual' : srcFs.due_date?.origin === 'ai' ? 'ai' : 'original') : 'ai',
          quote: dueRaw ? (srcFs.due_date?.quote ?? quotes[0].quote) : undefined,
          segmentSeq: quotes[0].segmentSeq,
          ...(srcFs.due_date?.note
            ? { note: srcFs.due_date.note }
            : dueRelative && dueRaw
              ? { note: `相对日期“${dueRaw}”已按会议日期 ${meetingDate} 换算为 ${dueDate}` }
              : dueRaw
                ? {}
                : { note: `原文未明确截止时间，AI 建议为 ${dueDate}` }),
        };
      } else {
        fs.due_date = { origin: 'ai', note: '缺少截止时间，请手动填写', segmentSeq: quotes[0].segmentSeq };
      }
      if (criteria.length > 0) {
        const acOrigin: FieldSource['origin'] = srcFs.acceptance_criteria?.origin === 'original' ? 'original' : 'ai';
        const acNote = srcFs.acceptance_criteria?.note ?? (acOrigin === 'original' ? undefined : '验收标准来源需核对');
        fs.acceptance_criteria = {
          origin: acOrigin,
          quote: srcFs.acceptance_criteria?.quote,
          segmentSeq: srcFs.acceptance_criteria?.segmentSeq ?? quotes[0].segmentSeq,
          ...(acNote ? { note: acNote } : {}),
        };
      } else {
        fs.acceptance_criteria = { origin: 'ai', note: '缺少验收标准，请手动补齐', segmentSeq: quotes[0].segmentSeq };
      }
      const publicSummary =
        (typeof item.publicSummary === 'string' && item.publicSummary.trim()) ||
        `【AI整理】${title}。负责人：${ownerId ? members.find((m) => m.id === ownerId)?.displayName ?? '' : '待确认'}；截止：${dueDate ?? '待确认'}。`;

      seq += 1;
      prepared.push({
        id: newId('c'),
        seq,
        title,
        requirement,
        ownerId,
        ownerRaw,
        ownerAmbiguous,
        ownerNote,
        dueDate,
        dueRaw,
        dueRelative,
        criteria,
        fs,
        quotes,
        publicSummary,
      });
    }

    const nowDone = nowIso(this.core.now());
    this.core.db.tx(() => {
      for (const p of prepared) {
        this.core.db.run(
          `INSERT INTO candidates(id, meeting_id, material_id, seq, title, requirement, owner_user_id, owner_raw, owner_ambiguous, owner_note, due_date, due_raw, due_relative, acceptance_criteria, field_sources, source_quotes, status, public_summary, created_at, updated_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`,
          p.id as string,
          meeting.id,
          material.id,
          p.seq as number,
          p.title as string,
          p.requirement as string,
          p.ownerId as string | null,
          p.ownerRaw as string | null,
          p.ownerAmbiguous ? 1 : 0,
          p.ownerNote as string | null,
          p.dueDate as string | null,
          p.dueRaw as string | null,
          p.dueRelative ? 1 : 0,
          JSON.stringify(p.criteria),
          JSON.stringify(p.fs),
          JSON.stringify(p.quotes),
          p.publicSummary as string,
          nowDone,
          nowDone,
        );
        inserted += 1;
      }
      this.core.db.run(
        "UPDATE extraction_runs SET status = 'done', provider = ?, error_message = NULL, finished_at = ? WHERE id = ?",
        active.version,
        nowDone,
        runId,
      );
    });
    void segById;
    void inserted;
  }

  // ---------- candidate editing ----------

  candidateView(row: CandidateRow): Record<string, unknown> {
    const owner = row.owner_user_id
      ? this.core.db.get<{ id: string; display_name: string }>('SELECT id, display_name FROM users WHERE id = ?', row.owner_user_id)
      : undefined;
    const errors = this.validateCandidate(row);
    return {
      id: row.id,
      meetingId: row.meeting_id,
      materialId: row.material_id,
      seq: row.seq,
      title: row.title,
      requirement: row.requirement,
      ownerUserId: row.owner_user_id,
      ownerName: owner?.display_name ?? null,
      ownerRaw: row.owner_raw,
      ownerAmbiguous: Boolean(row.owner_ambiguous),
      ownerNote: row.owner_note,
      ownerWarning: row.owner_warning,
      dueDate: row.due_date,
      dueRaw: row.due_raw,
      dueRelative: Boolean(row.due_relative),
      acceptanceCriteria: parseJson<string[]>(row.acceptance_criteria, []),
      fieldSources: parseJson<Record<string, FieldSource>>(row.field_sources, {}),
      sourceQuotes: parseJson<StoredSourceQuote[]>(row.source_quotes, []),
      publicSummary: row.public_summary,
      status: row.status,
      publishedItemId: row.published_item_id,
      mergedInto: row.merged_into,
      validationErrors: errors,
      valid: errors.length === 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  validateCandidate(row: CandidateRow): FieldError[] {
    const errors: FieldError[] = [];
    if (!row.title.trim()) errors.push({ field: 'title', message: '缺少事项标题' });
    if (!row.requirement.trim()) errors.push({ field: 'requirement', message: '缺少事项要求' });
    if (!row.owner_user_id) {
      if (row.owner_ambiguous) errors.push({ field: 'owner', message: row.owner_note || '存在重名或多名候选人，需手动选择负责人' });
      else errors.push({ field: 'owner', message: row.owner_note || '缺少负责人，请手动指定' });
    } else {
      const u = this.core.db.get<{ id: string; active: number }>('SELECT id, active FROM users WHERE id = ?', row.owner_user_id);
      if (!u || !u.active) errors.push({ field: 'owner', message: '负责人不存在或已停用' });
    }
    if (!row.due_date || !isValidDateStr(row.due_date)) errors.push({ field: 'dueDate', message: '缺少或无效的截止日期' });
    const criteria = parseJson<string[]>(row.acceptance_criteria, []);
    if (criteria.length === 0) errors.push({ field: 'acceptanceCriteria', message: '至少需要一条验收标准' });
    return errors;
  }

  requireCandidate(candidateId: string): CandidateRow {
    const c = this.core.db.get<CandidateRow>('SELECT * FROM candidates WHERE id = ?', candidateId);
    if (!c) throw notFound('候选事项不存在');
    return c;
  }

  updateCandidate(user: SessionUser, candidateId: string, patch: Record<string, unknown>): Record<string, unknown> {
    const c = this.requireCandidate(candidateId);
    const meeting = requireMeetingAccess(this.core, user, c.meeting_id, { organizerOnly: true });
    void meeting;
    if (c.status !== 'draft') throw conflict('只有草稿状态的候选事项可以编辑', 'not_draft');
    let title = c.title;
    if (patch.title !== undefined) {
      title = String(patch.title).trim().slice(0, 200);
      if (!title) throw badRequest('事项标题不能为空');
    }
    let requirement = c.requirement;
    if (patch.requirement !== undefined) requirement = String(patch.requirement).trim().slice(0, 4000);
    let ownerUserId = c.owner_user_id;
    let ownerAmbiguous = c.owner_ambiguous;
    let ownerNote = c.owner_note;
    let ownerRaw = c.owner_raw;
    let ownerWarning = c.owner_warning;
    const fs = parseJson<Record<string, FieldSource>>(c.field_sources, {});
    if (Object.prototype.hasOwnProperty.call(patch, 'ownerUserId')) {
      const v = patch.ownerUserId;
      if (v === null || v === '') {
        ownerUserId = null;
        if (c.owner_user_id) {
          ownerAmbiguous = 0;
          ownerNote = '已清除负责人，请手动指定';
          ownerWarning = null;
          fs.owner = { origin: 'manual', note: ownerNote };
        }
      } else {
        const u = this.core.db.get<{ id: string; display_name: string; active: number }>('SELECT id, display_name, active FROM users WHERE id = ?', String(v));
        if (!u || !u.active) throw badRequest('负责人不存在或已停用');
        ownerUserId = u.id;
        ownerRaw = u.display_name;
        ownerAmbiguous = 0;
        ownerNote = null;
        ownerWarning = null;
        fs.owner = { origin: 'manual', note: '组织者手动确认' };
      }
    }
    let dueDate = c.due_date;
    let dueRaw = c.due_raw;
    let dueRelative = c.due_relative;
    if (Object.prototype.hasOwnProperty.call(patch, 'dueDate')) {
      const v = patch.dueDate;
      if (v === null || v === '') {
        dueDate = null;
        dueRaw = null;
        dueRelative = 0;
        fs.due_date = { origin: 'manual', note: '待填写截止日期' };
      } else {
        if (!isValidDateStr(v)) throw badRequest('截止日期格式应为 YYYY-MM-DD');
        dueDate = v;
        dueRaw = null;
        dueRelative = 0;
        fs.due_date = { origin: 'manual', note: '组织者手动确认' };
      }
    }
    let criteriaText = c.acceptance_criteria;
    if (patch.acceptanceCriteria !== undefined) {
      if (!Array.isArray(patch.acceptanceCriteria)) throw badRequest('验收标准应为字符串数组');
      const criteria = [...new Set((patch.acceptanceCriteria as unknown[]).map((x) => String(x).trim()).filter((x) => x.length > 0))].slice(0, 20);
      criteriaText = JSON.stringify(criteria);
      fs.acceptance_criteria = { origin: 'manual', note: '组织者手动确认' };
    }
    let publicSummary = c.public_summary;
    if (patch.publicSummary !== undefined) publicSummary = String(patch.publicSummary).trim().slice(0, 2000);
    this.core.db.run(
      `UPDATE candidates SET title = ?, requirement = ?, owner_user_id = ?, owner_raw = ?, owner_ambiguous = ?, owner_note = ?, owner_warning = ?, due_date = ?, due_raw = ?, due_relative = ?, acceptance_criteria = ?, field_sources = ?, public_summary = ?, updated_at = ? WHERE id = ?`,
      title,
      requirement,
      ownerUserId,
      ownerRaw,
      ownerAmbiguous,
      ownerNote,
      ownerWarning,
      dueDate,
      dueRaw,
      dueRelative,
      criteriaText,
      JSON.stringify(fs),
      publicSummary,
      nowIso(this.core.now()),
      candidateId,
    );
    this.core.audit(user.id, 'candidate.update', 'candidate', candidateId, { fields: Object.keys(patch) });
    return this.candidateView(this.requireCandidate(candidateId));
  }

  mergeCandidates(user: SessionUser, meetingId: string, input: { primaryId: string; secondaryId: string }): Record<string, unknown> {
    requireMeetingAccess(this.core, user, meetingId, { organizerOnly: true });
    if (!input.primaryId || !input.secondaryId || input.primaryId === input.secondaryId) throw badRequest('请选择两条不同的候选事项进行合并');
    const primary = this.requireCandidate(input.primaryId);
    const secondary = this.requireCandidate(input.secondaryId);
    if (primary.meeting_id !== meetingId || secondary.meeting_id !== meetingId) throw badRequest('只能合并同一会议内的候选事项');
    if (primary.status !== 'draft' || secondary.status !== 'draft') throw conflict('只有草稿状态的候选事项可以合并', 'not_draft');
    const fsP = parseJson<Record<string, FieldSource>>(primary.field_sources, {});
    const fsS = parseJson<Record<string, FieldSource>>(secondary.field_sources, {});
    const criteria = [...new Set([...parseJson<string[]>(primary.acceptance_criteria, []), ...parseJson<string[]>(secondary.acceptance_criteria, [])])];
    const quotes = [...parseJson<StoredSourceQuote[]>(primary.source_quotes, []), ...parseJson<StoredSourceQuote[]>(secondary.source_quotes, [])].filter(
      (q, i, arr) => arr.findIndex((x) => x.quote === q.quote && x.segmentId === q.segmentId) === i,
    );
    const requirement =
      primary.requirement.trim() === secondary.requirement.trim()
        ? primary.requirement
        : `${primary.requirement.trim()}\n${secondary.requirement.trim()}`.slice(0, 4000);
    const mergedFs = { ...fsS, ...fsP };
    if (primary.owner_user_id || !secondary.owner_user_id) {
      mergedFs.owner = fsP.owner ?? fsS.owner ?? { origin: 'ai' };
    } else {
      mergedFs.owner = fsS.owner ?? { origin: 'ai' };
    }
    if (primary.due_date) mergedFs.due_date = fsP.due_date ?? { origin: 'original' };
    else if (secondary.due_date) mergedFs.due_date = { ...(fsS.due_date ?? { origin: 'original' }) };
    mergedFs.acceptance_criteria = fsP.acceptance_criteria ?? fsS.acceptance_criteria ?? { origin: 'ai' };
    const now = nowIso(this.core.now());
    this.core.db.tx(() => {
      this.core.db.run(
        `UPDATE candidates SET requirement = ?, owner_user_id = COALESCE(owner_user_id, ?), owner_raw = COALESCE(owner_raw, ?), owner_ambiguous = CASE WHEN owner_user_id IS NOT NULL THEN 0 WHEN ? IS NOT NULL THEN 0 ELSE owner_ambiguous END, owner_note = CASE WHEN owner_user_id IS NOT NULL THEN owner_note WHEN ? IS NOT NULL THEN NULL ELSE COALESCE(owner_note, ?) END, due_date = COALESCE(due_date, ?), due_raw = COALESCE(due_raw, ?), due_relative = CASE WHEN due_date IS NULL AND ? IS NOT NULL THEN ? ELSE due_relative END, acceptance_criteria = ?, field_sources = ?, source_quotes = ?, public_summary = CASE WHEN public_summary = '' THEN ? ELSE public_summary END, updated_at = ? WHERE id = ?`,
        requirement,
        secondary.owner_user_id,
        secondary.owner_raw,
        secondary.owner_user_id,
        secondary.owner_user_id,
        secondary.owner_note,
        secondary.due_date,
        secondary.due_raw,
        secondary.due_date,
        secondary.due_relative,
        JSON.stringify(criteria),
        JSON.stringify(mergedFs),
        JSON.stringify(quotes),
        secondary.public_summary,
        now,
        primary.id,
      );
      this.core.db.run(
        "UPDATE candidates SET status = 'discarded', merged_into = ?, updated_at = ? WHERE id = ?",
        primary.id,
        now,
        secondary.id,
      );
    });
    this.core.audit(user.id, 'candidate.merge', 'candidate', primary.id, { secondaryId: secondary.id });
    return this.candidateView(this.requireCandidate(primary.id));
  }

  addManualCandidate(user: SessionUser, meetingId: string, input: Record<string, unknown>): Record<string, unknown> {
    requireMeetingAccess(this.core, user, meetingId, { organizerOnly: true });
    const title = String(input.title ?? '').trim().slice(0, 200);
    if (!title) throw badRequest('请填写事项标题');
    const requirement = String(input.requirement ?? '').trim().slice(0, 4000);
    let ownerId: string | null = null;
    let ownerRaw: string | null = null;
    if (input.ownerUserId) {
      const u = this.core.db.get<{ id: string; display_name: string; active: number }>('SELECT id, display_name, active FROM users WHERE id = ?', String(input.ownerUserId));
      if (!u || !u.active) throw badRequest('负责人不存在或已停用');
      ownerId = u.id;
      ownerRaw = u.display_name;
    }
    let dueDate: string | null = null;
    if (input.dueDate) {
      if (!isValidDateStr(input.dueDate)) throw badRequest('截止日期格式应为 YYYY-MM-DD');
      dueDate = input.dueDate;
    }
    const criteria = Array.isArray(input.acceptanceCriteria)
      ? [...new Set((input.acceptanceCriteria as unknown[]).map((x) => String(x).trim()).filter((x) => x.length > 0))].slice(0, 20)
      : [];
    const publicSummary = String(input.publicSummary ?? '').trim() || `【AI整理】${title}。`;
    const quotes: StoredSourceQuote[] = [];
    if (Array.isArray(input.sourceQuotes)) {
      const segs = this.core.db.all<SegmentRow>('SELECT * FROM transcript_segments WHERE meeting_id = ?', meetingId);
      for (const q of input.sourceQuotes as { quote?: string; segmentId?: string }[]) {
        const quote = typeof q?.quote === 'string' ? q.quote.trim().slice(0, 300) : '';
        if (!quote) continue;
        const seg = q.segmentId ? segs.find((s) => s.id === q.segmentId && s.text.includes(quote)) : segs.find((s) => s.text.includes(quote));
        if (!seg) continue;
        quotes.push({ quote, segmentId: seg.id, segmentSeq: seg.seq, startMs: seg.start_ms, endMs: seg.end_ms });
      }
    }
    const fs: Record<string, FieldSource> = {
      title: { origin: 'manual', note: '组织者手工新增' },
      requirement: { origin: 'manual' },
      owner: { origin: 'manual' },
      due_date: { origin: 'manual' },
      acceptance_criteria: { origin: 'manual' },
    };
    const seq = (this.core.db.get<{ m: number }>('SELECT COALESCE(MAX(seq), 0) AS m FROM candidates WHERE meeting_id = ?', meetingId)?.m ?? 0) + 1;
    const id = newId('c');
    const now = nowIso(this.core.now());
    this.core.db.run(
      `INSERT INTO candidates(id, meeting_id, material_id, seq, title, requirement, owner_user_id, owner_raw, owner_ambiguous, owner_note, due_date, due_raw, due_relative, acceptance_criteria, field_sources, source_quotes, status, public_summary, created_at, updated_at)
       VALUES(?, ?, NULL, ?, ?, ?, ?, ?, 0, NULL, ?, NULL, 0, ?, ?, ?, 'draft', ?, ?, ?)`,
      id,
      meetingId,
      seq,
      title,
      requirement,
      ownerId,
      ownerRaw,
      dueDate,
      JSON.stringify(criteria),
      JSON.stringify(fs),
      JSON.stringify(quotes),
      publicSummary,
      now,
      now,
    );
    this.core.audit(user.id, 'candidate.add_manual', 'candidate', id, { meetingId });
    return this.candidateView(this.requireCandidate(id));
  }

  discardCandidate(user: SessionUser, candidateId: string, reason?: string): Record<string, unknown> {
    const c = this.requireCandidate(candidateId);
    requireMeetingAccess(this.core, user, c.meeting_id, { organizerOnly: true });
    if (c.status !== 'draft') throw conflict('只有草稿状态的候选事项可以忽略', 'not_draft');
    this.core.db.run("UPDATE candidates SET status = 'discarded', updated_at = ? WHERE id = ?", nowIso(this.core.now()), candidateId);
    this.core.audit(user.id, 'candidate.discard', 'candidate', candidateId, { reason: reason ?? '' });
    return this.candidateView(this.requireCandidate(candidateId));
  }

  /** After organizer corrects speaker names, re-check affected draft candidates only. Published items are never auto-reassigned. */
  recheckDraftCandidatesAfterSegmentChange(segmentIds: string[]): { candidateId: string; ownerUserId: string; ownerWarning: string }[] {
    if (segmentIds.length === 0) return [];
    const segs = segmentIds
      .map((id) => this.core.db.get<SegmentRow>('SELECT * FROM transcript_segments WHERE id = ?', id))
      .filter((s): s is SegmentRow => Boolean(s));
    if (segs.length === 0) return [];
    const segIdSet = new Set(segs.map((s) => s.id));
    const materialIds = [...new Set(segs.map((s) => s.material_id))];
    const meetingIds = [...new Set(segs.map((s) => s.meeting_id))];
    const updated: { candidateId: string; ownerUserId: string; ownerWarning: string }[] = [];
    for (const meetingId of meetingIds) {
      const drafts = this.core.db.all<CandidateRow>("SELECT * FROM candidates WHERE meeting_id = ? AND status = 'draft'", meetingId);
      for (const c of drafts) {
        if (c.owner_user_id || c.owner_ambiguous) continue;
        const fs = parseJson<Record<string, FieldSource>>(c.field_sources, {});
        if (fs.owner?.origin === 'manual') continue;
        const quotes = parseJson<StoredSourceQuote[]>(c.source_quotes, []);
        const refSegIds = new Set(quotes.map((q) => q.segmentId).filter((x): x is string => Boolean(x)));
        const related = [...refSegIds].some((id) => segIdSet.has(id)) || (c.material_id ? materialIds.includes(c.material_id) : false);
        if (!related) continue;
        let assigned: SegmentRow | undefined;
        for (const s of segs) {
          if (s.material_id !== c.material_id) continue;
          if (!s.assigned_user_id) continue;
          if (refSegIds.has(s.id) || !refSegIds.size) {
            assigned = s;
            break;
          }
        }
        if (!assigned) continue;
        const u = this.core.db.get<{ id: string; display_name: string; active: number }>('SELECT id, display_name, active FROM users WHERE id = ?', assigned.assigned_user_id!);
        if (!u) continue;
        const warning = `根据更正后的发言人姓名推断负责人为 ${u.display_name}，请核对后确认`;
        fs.owner = { origin: 'ai', note: warning, segmentSeq: assigned.seq };
        this.core.db.run(
          'UPDATE candidates SET owner_user_id = ?, owner_raw = ?, owner_ambiguous = 0, owner_note = NULL, owner_warning = ?, field_sources = ?, updated_at = ? WHERE id = ?',
          u.id,
          u.display_name,
          warning,
          JSON.stringify(fs),
          nowIso(this.core.now()),
          c.id,
        );
        updated.push({ candidateId: c.id, ownerUserId: u.id, ownerWarning: warning });
      }
    }
    return updated;
  }

  assertOrganizer(user: SessionUser, meetingId: string): MeetingRow {
    return requireMeetingAccess(this.core, user, meetingId, { organizerOnly: true });
  }
}
