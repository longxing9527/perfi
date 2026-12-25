import type { Core } from '../core.ts';
import { parseJson } from '../db/database.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { decorateBlocks, docToMarkdown, legacyContentToDoc, sanitizeMinutesDoc } from '../lib/minutes-doc.ts';
import type { DecoratedBlock, MinutesDoc, MinutesTemplateSpec } from '../lib/minutes-doc.ts';
import { BadFileError } from '../lib/fileerrors.ts';
import { extractDocxText } from '../lib/docparse.ts';
import { buildDocx } from '../lib/docxgen.ts';
import { convertOfficeToDocx } from '../lib/office-convert.ts';
import { readTemplateSource, renderMinutesDocx } from '../lib/minutes-docx.ts';
import type { RenderContext } from '../lib/minutes-docx.ts';
import { dateInTz, nowIso, timeInTz } from '../lib/time.ts';
import { createActiveTextProvider } from '../providers/text/index.ts';
import type { SourceSegment } from '../providers/text/types.ts';
import { requireMeetingAccess } from './access.ts';
import type { SessionUser, SeriesRow } from './directory.ts';
import type { CandidateRow, JobRow, MeetingMinutesRow, MeetingRow, MinutesTemplateRow, SegmentRow } from './rows.ts';
import {
  buildRuleMinutesDoc,
  defaultDocNoText,
  extractTimeOfDay,
  generateWithAi,
  getCompleteJsonFn,
  runQualityCheck,
} from './minutes-engine.ts';
import type { EngineMeetingInput, QualityReport } from './minutes-engine.ts';
import { DEFAULT_MINUTES_SYSTEM_PROMPT } from './settings.ts';
import { ensureMinutesPresets, GENERAL_TEMPLATE_ID } from './minutes-presets.ts';
import {
  canManageTemplate,
  createTemplateRecord,
  deleteTemplateRecord,
  extractDraftForUser,
  listTemplatesForUser,
  readMasterMeta,
  resolveTemplateForMeeting,
  templateLayout,
  templateSpec,
  templateToView,
  updateTemplateRecord,
} from './minutes-templates.ts';
import type { TemplateUpsertInput, TemplateView } from './minutes-templates.ts';

interface SegmentTrace {
  meetingIndex: number;
  segmentId: string;
  materialId: string;
  originalSeq: number;
  speaker: string;
  text: string;
}

interface BlockSource {
  seq: number;
  speaker: string;
  text: string;
}

function extractNamesFromLeaderTitles(text: string): string[] {
  const names: string[] = [];
  for (const line of (text || '').split(/\r?\n/)) {
    const m = /^\s*([\u4e00-\u9fa5]{2,4})\s*[:：]/.exec(line);
    if (m) names.push(m[1]);
  }
  return names;
}

function providerDisplayText(row: Pick<MeetingMinutesRow, 'provider' | 'model_version'>): string {
  const p = row.provider || '';
  if (p === 'rule-engine') return '内置规则引擎（离线）';
  if (p.startsWith('openai')) return `AI 大模型（${(row.model_version || '').replace(/^openai-compatible:/, '')}）`;
  if (p.includes('rule-fallback')) return `AI 大模型（生成异常，已回退离线规则初稿）`;
  return p;
}

export class MinutesService {
  core: Core;

  constructor(core: Core) {
    this.core = core;
    ensureMinutesPresets(core);
  }

  private getRow(meetingId: string): MeetingMinutesRow | undefined {
    return this.core.db.get<MeetingMinutesRow>('SELECT * FROM meeting_minutes WHERE meeting_id = ?', meetingId);
  }

  private defaultTitle(meetingTitle: string): string {
    const t = meetingTitle.trim();
    return t.endsWith('会议纪要') || t.endsWith('纪要') ? t : `${t}会议纪要`;
  }

  private getTemplateRow(id: string | undefined | null): MinutesTemplateRow | undefined {
    if (!id) return undefined;
    return this.core.db.get<MinutesTemplateRow>('SELECT * FROM minutes_templates WHERE id = ?', id);
  }

  private meetingDateParts(m: MeetingRow): { meetingDateYmd: string; meetingDateCn: string; meetingTimeText: string; timeOfDayText: string } {
    const tz = this.core.settings.getOrg().timezone;
    const started = new Date(m.started_at);
    const d = dateInTz(started, tz);
    const t = timeInTz(started, tz);
    const meetingDateYmd = `${d.slice(0, 4)}年${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日`;
    const { meetingTimeText, timeOfDayText } = extractTimeOfDay(meetingDateYmd, m.started_at, t);
    return { meetingDateYmd, meetingDateCn: meetingDateYmd, meetingTimeText, timeOfDayText };
  }

  private resolveHeaderFields(m: MeetingRow, tpl: MinutesTemplateRow | undefined, spec: MinutesTemplateSpec, orgName: string, meetingDateYmd: string) {
    const series = m.series_id ? this.core.directory.getSeriesRow(m.series_id) : undefined;
    const meta = readMasterMeta(tpl);
    const redheadTitle = (meta.redheadTitle || series?.redhead_title || '').trim();
    const issueDept = (series?.issue_dept || meta.issueDept || `${orgName}综合管理部`).trim();
    const docNoPrefix = (series?.doc_no_prefix || meta.docNoPrefix || '').trim();
    const wantsDocNo = spec.docNoEnabled || (spec.redheadEnabled && spec.redheadMetaMode === 'docNoCenter');
    const docNo = wantsDocNo ? defaultDocNoText(docNoPrefix, meetingDateYmd) : '';
    return { series, meta, redheadTitle, issueDept, docNoPrefix, docNo };
  }

  templateInfo(user: SessionUser) {
    const cfg = this.core.settings.getMinutes();
    const general = this.getTemplateRow(GENERAL_TEMPLATE_ID);
    const templates = listTemplatesForUser(this.core, user).map((r) => templateToView(r));
    return {
      autoGenerate: cfg.autoGenerate,
      systemPrompt: cfg.systemPrompt,
      defaultSystemPrompt: DEFAULT_MINUTES_SYSTEM_PROMPT,
      aiReviewEnabled: cfg.aiReviewEnabled,
      generalTemplateId: GENERAL_TEMPLATE_ID,
      generalTemplate: general ? templateToView(general) : null,
      templates,
    };
  }

  getTemplateInfo(user: SessionUser): Record<string, unknown> {
    return this.templateInfo(user);
  }

  private collectSegments(meetingId: string): { rows: SegmentRow[]; traces: SegmentTrace[]; sourceSegments: SourceSegment[] } {
    const rows = this.core.db.all<SegmentRow>(
      `SELECT s.* FROM transcript_segments s
       JOIN materials m ON m.id = s.material_id
       WHERE s.meeting_id = ? AND m.status = 'ready'
       ORDER BY m.created_at ASC, s.seq ASC, s.start_ms ASC, s.rowid ASC`,
      meetingId,
    );
    const traces: SegmentTrace[] = [];
    const sourceSegments: SourceSegment[] = [];
    rows.forEach((s, idx) => {
      const meetingIndex = idx + 1;
      const speaker = (s.display_name || s.speaker_label || s.speaker_key || '发言人').trim();
      traces.push({
        meetingIndex,
        segmentId: s.id,
        materialId: s.material_id,
        originalSeq: s.seq,
        speaker,
        text: s.text.slice(0, 120),
      });
      sourceSegments.push({
        id: s.id,
        seq: meetingIndex,
        startMs: s.start_ms,
        endMs: s.end_ms,
        speakerKey: s.speaker_key,
        speakerLabel: s.speaker_label,
        displayName: s.display_name,
        assignedUserId: s.assigned_user_id,
        text: s.text,
      });
    });
    return { rows, traces, sourceSegments };
  }

  private collectDecisions(meetingId: string, traces: SegmentTrace[]): {
    seq: number;
    title: string;
    requirement: string;
    ownerName: string;
    dueDate: string;
    acceptanceCriteria: string[];
    segmentSeqs: number[];
  }[] {
    const candidates = this.core.db.all<CandidateRow>(
      "SELECT * FROM candidates WHERE meeting_id = ? AND status != 'discarded' ORDER BY seq ASC, created_at ASC",
      meetingId,
    );
    const traceIndexByMatSeq = new Map<string, number>();
    for (const t of traces) traceIndexByMatSeq.set(`${t.materialId}:${t.originalSeq}`, t.meetingIndex);

    const userName = (id: string | null): string | null => {
      if (!id) return null;
      return this.core.db.get<{ display_name: string }>('SELECT display_name FROM users WHERE id = ?', id)?.display_name ?? null;
    };

    const list: Omit<ReturnType<MinutesService['collectDecisions']>[number], 'seq'>[] = [];
    for (const c of candidates) {
      let title = c.title;
      let requirement = c.requirement;
      let ownerName = userName(c.owner_user_id) || (c.owner_raw ? c.owner_raw.trim() : '') || '待定';
      let dueDate = c.due_date || (c.due_raw ? c.due_raw.trim() : '') || '待定';
      let criteria = parseJson<string[]>(c.acceptance_criteria, []);
      const seqSet = new Set<number>();
      const quotes = parseJson<{ segmentId?: string; segmentSeq?: number }[]>(c.source_quotes, []);

      if (c.status === 'published' && c.published_item_id) {
        const item = this.core.db.get<{
          title: string;
          requirement: string;
          owner_id: string;
          due_date: string;
          acceptance_criteria: string;
          status: string;
        }>('SELECT title, requirement, owner_id, due_date, acceptance_criteria, status FROM items WHERE id = ?', c.published_item_id);
        if (!item || item.status === 'revoked') continue;
        title = item.title;
        requirement = item.requirement;
        ownerName = userName(item.owner_id) || ownerName;
        dueDate = item.due_date;
        criteria = parseJson<string[]>(item.acceptance_criteria, criteria);
      }

      for (const q of quotes) {
        if (q.segmentId) {
          const tr = traces.find((t) => t.segmentId === q.segmentId);
          if (tr) seqSet.add(tr.meetingIndex);
        }
        if (c.material_id && typeof q.segmentSeq === 'number') {
          const mi = traceIndexByMatSeq.get(`${c.material_id}:${q.segmentSeq}`);
          if (mi) seqSet.add(mi);
        }
      }

      const normKey = `${title.replace(/\s+/g, '')}|${ownerName}`;
      const existing = list.find((d) => `${d.title.replace(/\s+/g, '')}|${d.ownerName}` === normKey);
      if (existing) {
        for (const mi of seqSet) if (!existing.segmentSeqs.includes(mi)) existing.segmentSeqs.push(mi);
        continue;
      }
      list.push({
        title,
        requirement,
        ownerName,
        dueDate,
        acceptanceCriteria: Array.isArray(criteria) ? criteria.filter(Boolean) : [],
        segmentSeqs: [...seqSet].sort((a, b) => a - b).slice(0, 12),
      });
    }
    return list.slice(0, 60).map((d, i) => ({ ...d, seq: i + 1 }));
  }

  /** Trigger manual or automatic generation. Returns updated row/view. */
  enqueue(
    user: SessionUser | null,
    meetingId: string,
    opts: { trigger: 'auto' | 'manual'; templateId?: string; extraInstruction?: string; engine?: 'auto' | 'rule' } = { trigger: 'manual' },
  ): MeetingMinutesRow {
    const m = this.core.db.get<MeetingRow>('SELECT * FROM meetings WHERE id = ?', meetingId);
    if (!m) throw notFound('会议不存在');
    const existing = this.getRow(meetingId);
    if (opts.trigger === 'auto') {
      if (!this.core.settings.getMinutes().autoGenerate) {
        if (existing) return existing;
        throw conflict('系统已关闭音频导入后自动生成会议纪要');
      }
      // Never silently overwrite minutes that the user has already edited/confirmed
      if (existing && existing.edited) return existing;
    } else {
      if (!user) throw badRequest('未登录');
      requireMeetingAccess(this.core, user, meetingId, { organizerOnly: true });
    }

    const { rows: segs } = this.collectSegments(meetingId);
    if (segs.length === 0) {
      if (opts.trigger === 'auto') {
        if (existing) return existing;
      }
      throw badRequest('会议尚无已完成的转写片段或纪要文本，请先上传录音并等待转写完成（或上传文字纪要）');
    }

    const template = resolveTemplateForMeeting(this.core, m, opts.templateId);
    const now = nowIso(this.core.now());
    const requestId = newId('mr');
    const engine = opts.engine === 'rule' ? 'rule' : 'auto';
    const extraInstruction = (opts.extraInstruction ?? '').trim().slice(0, 2000);

    // Cancel superseded pending jobs for the same meeting so latest settings win
    const pendingJobs = this.core.db.all<{ id: string; payload: string }>(
      "SELECT id, payload FROM background_jobs WHERE type = 'minutes' AND status = 'pending'",
    );
    for (const pj of pendingJobs) {
      const p = parseJson<{ meetingId?: string }>(pj.payload, {});
      if (p.meetingId === meetingId) {
        this.core.db.run("UPDATE background_jobs SET status = 'cancelled', last_error = '已被新的生成请求取代', updated_at = ? WHERE id = ?", now, pj.id);
      }
    }

    this.core.db.tx(() => {
      if (existing) {
        this.core.db.run(
          `UPDATE meeting_minutes SET request_id = ?, status = 'pending', template_id = ?, template_text = ?, provider = ?, model_version = ?,
           error_message = NULL, attempts = 0, updated_at = ? WHERE meeting_id = ?`,
          requestId,
          template.id,
          extraInstruction,
          engine === 'rule' ? 'rule-engine' : 'active',
          engine,
          now,
          meetingId,
        );
      } else {
        this.core.db.run(
          `INSERT INTO meeting_minutes(meeting_id, request_id, status, template_id, template_text, provider, model_version, created_at, updated_at)
           VALUES(?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
          meetingId,
          requestId,
          template.id,
          extraInstruction,
          engine === 'rule' ? 'rule-engine' : 'active',
          engine,
          now,
          now,
        );
      }
      this.core.jobs.enqueue(
        'minutes',
        { meetingId, requestId, templateId: template.id, engine, extraInstruction },
        { dedupeKey: `minutes:${requestId}`, maxAttempts: engine === 'rule' ? 1 : Math.min(this.core.config.extractMaxAttempts, 3) },
      );
    });

    if (opts.trigger === 'manual' && user) {
      this.core.audit(user.id, 'minutes.generate_requested', 'meeting', meetingId, {
        engine,
        templateId: template.id,
        templateName: template.name,
        hasExtraInstruction: Boolean(extraInstruction),
      });
    }
    return this.getRow(meetingId)!;
  }

  markAttemptError(meetingId: string, requestId: string, message: string, final: boolean): void {
    const row = this.getRow(meetingId);
    if (!row || row.request_id !== requestId) return;
    this.core.db.run(
      'UPDATE meeting_minutes SET status = ?, error_message = ?, attempts = attempts + 1, updated_at = ? WHERE meeting_id = ?',
      final ? 'failed' : 'pending',
      message.slice(0, 500),
      nowIso(this.core.now()),
      meetingId,
    );
  }

  /** Returns true when job is finished (markDone by worker), false when deferred for later retry. */
  async runJob(job: JobRow): Promise<boolean> {
    const payload = parseJson<{ meetingId?: string; requestId?: string; templateId?: string; engine?: string; extraInstruction?: string }>(job.payload, {});
    const meetingId = String(payload.meetingId ?? '');
    const requestId = String(payload.requestId ?? '');
    const row = this.getRow(meetingId);
    if (!row || row.request_id !== requestId) return true; // superseded

    // Auto generation waits briefly for candidate extraction so decisions table is complete.
    if (job.attempts < 5) {
      const runningEx = this.core.db.get<{ c: number }>(
        "SELECT COUNT(*) AS c FROM extraction_runs WHERE meeting_id = ? AND status IN ('pending','running')",
        meetingId,
      )?.c ?? 0;
      if (runningEx > 0) {
        this.core.jobs.scheduleRetry(job, '等待事项提取完成后生成会议纪要', 2000);
        return false;
      }
    }

    const { traces, sourceSegments } = this.collectSegments(meetingId);
    if (sourceSegments.length === 0) throw badRequest('没有可用的转写片段');

    const m = this.core.db.get<MeetingRow>('SELECT * FROM meetings WHERE id = ?', meetingId)!;
    const org = this.core.settings.getOrg();
    const cfg = this.core.settings.getMinutes();
    const organizerName =
      this.core.db.get<{ display_name: string }>('SELECT display_name FROM users WHERE id = ?', m.organizer_id)?.display_name ?? '';
    const participants = this.core.db
      .all<{ display_name: string }>(
        'SELECT u.display_name FROM meeting_participants mp JOIN users u ON u.id = mp.user_id WHERE mp.meeting_id = ? ORDER BY u.display_name ASC',
        meetingId,
      )
      .map((r) => r.display_name);
    const agendas = this.core.db
      .all<{ title: string; content: string }>('SELECT title, content FROM agenda_topics WHERE meeting_id = ? ORDER BY position ASC, created_at ASC', meetingId);
    const decisions = this.collectDecisions(meetingId, traces);

    let template = this.getTemplateRow(row.template_id) || this.getTemplateRow(payload.templateId);
    if (!template) template = resolveTemplateForMeeting(this.core, m);
    const spec = templateSpec(template);
    const layout = templateLayout(template);
    const dates = this.meetingDateParts(m);
    const series: SeriesRow | undefined = m.series_id ? this.core.directory.getSeriesRow(m.series_id) : undefined;
    const header = this.resolveHeaderFields(m, template, spec, org.name, dates.meetingDateYmd);

    const input: EngineMeetingInput = {
      meetingTitle: m.title,
      meetingDateCn: dates.meetingDateCn,
      meetingTimeText: dates.meetingTimeText,
      timeOfDayText: dates.timeOfDayText,
      orgName: org.name,
      issueDept: header.issueDept,
      docNoPrefix: header.docNoPrefix,
      redheadTitle: header.redheadTitle,
      organizerName,
      participants,
      agendas,
      defaultAttendeesNote: series?.default_attendees_note || '',
      leaderTitles: series?.leader_titles || '',
      seriesPrompt: series?.series_prompt || '',
      templatePrompt: template.prompt_text || '',
      extraInstruction: String(payload.extraInstruction ?? row.template_text ?? '').trim() || undefined,
      segments: sourceSegments,
      decisionsHint: decisions.map((d) => ({
        title: d.title,
        requirement: d.requirement,
        ownerName: d.ownerName === '待定' ? null : d.ownerName,
        dueDate: d.dueDate === '待定' ? null : d.dueDate,
        acceptanceCriteria: d.acceptanceCriteria,
        segmentSeqs: d.segmentSeqs,
      })),
    };

    this.core.db.run("UPDATE meeting_minutes SET status = 'running', updated_at = ? WHERE meeting_id = ?", nowIso(this.core.now()), meetingId);

    const useRule = payload.engine === 'rule' || this.core.settings.getText().mode !== 'openai';
    let doc: MinutesDoc;
    let providerLabel = 'rule-engine';
    let modelVersion = 'rule-engine-v2';
    let aiReviewed = false;
    let aiReviewSummary = '';

    if (useRule) {
      doc = buildRuleMinutesDoc(input, spec, '').doc;
    } else {
      const active = createActiveTextProvider(this.core);
      const completeJson = getCompleteJsonFn(active.provider);
      if (!completeJson) {
        doc = buildRuleMinutesDoc(input, spec, '').doc;
      } else {
        const ai = await generateWithAi(completeJson, input, spec, cfg.systemPrompt, { aiReviewEnabled: cfg.aiReviewEnabled });
        doc = ai.doc;
        aiReviewed = ai.aiReviewed;
        aiReviewSummary = ai.aiReviewSummary;
        providerLabel = active.label;
        modelVersion = active.version;
        const hasBody = doc.blocks.some((b) => b.kind === 'item' || b.kind === 'paragraph');
        if (!hasBody) {
          const ruleDoc = buildRuleMinutesDoc(input, spec, '').doc;
          doc = { ...ruleDoc, title: doc.title || ruleDoc.title };
          aiReviewed = false;
          aiReviewSummary = 'AI 返回正文为空，已自动回退离线规则初稿，请人工核对后定稿';
          providerLabel = `${active.label}+rule-fallback`;
        }
      }
    }

    // Attach masthead/top-level fields generated deterministically (AI never outputs these blocks)
    doc = {
      ...doc,
      title: (doc.title || '').trim() || this.defaultTitle(m.title),
      ...(header.docNo ? { docNo: header.docNo } : {}),
      ...(header.redheadTitle || spec.redheadEnabled ? { redheadTitle: header.redheadTitle || `${org.name}会议纪要` } : {}),
    };
    doc = sanitizeMinutesDoc(doc, this.defaultTitle(m.title));

    const transcriptText = sourceSegments.map((s) => `${s.displayName || s.speakerLabel || '发言人'}：${s.text}`).join('\n');
    const knownNames = [
      ...new Set(
        [
          organizerName,
          ...participants,
          ...sourceSegments.map((s) => s.displayName || '').filter(Boolean),
          ...extractNamesFromLeaderTitles(series?.leader_titles || ''),
        ].filter(Boolean),
      ),
    ];
    const isSpeech = spec.groupMode === 'none' && !spec.leadEnabled;
    const quality = runQualityCheck(doc, spec, {
      transcriptText,
      knownNames,
      isSpeech,
      aiReviewed,
      aiReviewSummary,
    });
    const markdown = docToMarkdown(doc, spec);
    const now = nowIso(this.core.now());

    // Verify still current before writing results
    const cur = this.getRow(meetingId);
    if (!cur || cur.request_id !== requestId) return true;

    this.core.db.run(
      `UPDATE meeting_minutes SET status = 'ready', title = ?, content_json = '{}', doc_json = ?, markdown = ?, template_id = ?,
       review_status = 'draft', quality_json = ?, revised_docx = NULL, revised_filename = '', revised_text = '',
       provider = ?, model_version = ?, edited = 0, version = version + 1,
       error_message = NULL, attempts = ?, updated_at = ? WHERE meeting_id = ?`,
      doc.title,
      JSON.stringify(doc),
      markdown,
      template.id,
      JSON.stringify(quality),
      providerLabel,
      modelVersion,
      job.attempts,
      now,
      meetingId,
    );
    this.core.audit(null, 'minutes.generated', 'meeting', meetingId, {
      provider: providerLabel,
      templateId: template.id,
      version: cur.version + 1,
      blocks: doc.blocks.length,
      qualityErrors: quality.errorCount,
      qualityWarns: quality.warnCount,
      aiReviewed,
    });
    return true;
  }

  private docFromRow(row: MeetingMinutesRow | undefined, meetingTitle: string): MinutesDoc | null {
    if (!row) return null;
    if (row.doc_json && row.doc_json !== '{}') {
      const parsed = parseJson<Record<string, unknown> | null>(row.doc_json, null);
      if (parsed) return sanitizeMinutesDoc(parsed, row.title || this.defaultTitle(meetingTitle));
    }
    if (row.content_json && row.content_json !== '{}') {
      const legacy = parseJson<Record<string, unknown> | null>(row.content_json, null);
      if (legacy) return legacyContentToDoc(legacy);
    }
    return null;
  }

  private resolveMinutesTemplate(row: MeetingMinutesRow | undefined, m: MeetingRow): MinutesTemplateRow | undefined {
    const t = this.getTemplateRow(row?.template_id);
    if (t) return t;
    try {
      return resolveTemplateForMeeting(this.core, m);
    } catch {
      return this.getTemplateRow(GENERAL_TEMPLATE_ID);
    }
  }

  private buildQualityContext(meetingId: string, m: MeetingRow, tpl: MinutesTemplateRow | undefined, spec: MinutesTemplateSpec) {
    const { sourceSegments } = this.collectSegments(meetingId);
    const organizerName =
      this.core.db.get<{ display_name: string }>('SELECT display_name FROM users WHERE id = ?', m.organizer_id)?.display_name ?? '';
    const participants = this.core.db
      .all<{ display_name: string }>(
        'SELECT u.display_name FROM meeting_participants mp JOIN users u ON u.id = mp.user_id WHERE mp.meeting_id = ? ORDER BY u.display_name ASC',
        meetingId,
      )
      .map((r) => r.display_name);
    const series = m.series_id ? this.core.directory.getSeriesRow(m.series_id) : undefined;
    const transcriptText = sourceSegments.map((s) => `${s.displayName || s.speakerLabel || '发言人'}：${s.text}`).join('\n');
    const knownNames = [
      ...new Set(
        [
          organizerName,
          ...participants,
          ...sourceSegments.map((s) => s.displayName || '').filter(Boolean),
          ...extractNamesFromLeaderTitles(series?.leader_titles || ''),
        ].filter(Boolean),
      ),
    ];
    const isSpeech = spec.groupMode === 'none' && !spec.leadEnabled;
    void tpl;
    return { transcriptText, knownNames, isSpeech };
  }

  view(user: SessionUser, meetingId: string): Record<string, unknown> {
    const m = requireMeetingAccess(this.core, user, meetingId);
    const row = this.getRow(meetingId);
    const traceByIndex = new Map(this.collectSegments(meetingId).traces.map((t) => [t.meetingIndex, t]));
    const series = m.series_id ? this.core.directory.getSeriesRow(m.series_id) : undefined;
    const tpl = this.resolveMinutesTemplate(row, m);
    const spec = templateSpec(tpl);
    const layout = templateLayout(tpl);
    const doc = this.docFromRow(row, m.title);

    const attachSources = (refs: number[] | undefined): BlockSource[] =>
      (refs || [])
        .map((n) => traceByIndex.get(n))
        .filter((t): t is SegmentTrace => Boolean(t))
        .slice(0, 5)
        .map((t) => ({ seq: t.meetingIndex, speaker: t.speaker, text: t.text }));

    const decoratedBlocks = doc
      ? decorateBlocks(doc, spec).map((b: DecoratedBlock) => ({
          ...b,
          sources: attachSources(b.refs),
        }))
      : [];

    let defaultTemplateId = GENERAL_TEMPLATE_ID;
    try {
      defaultTemplateId = resolveTemplateForMeeting(this.core, m).id;
    } catch {
      defaultTemplateId = tpl?.id || GENERAL_TEMPLATE_ID;
    }

    const seriesMap = new Map<string, string>();
    for (const s of this.core.directory.listSeriesAccessible(user.id, user.isAdmin)) seriesMap.set(s.id, s.name);
    const availableTemplates = listTemplatesForUser(this.core, user)
      .filter((t) => t.enabled)
      .map((t) => ({
        ...templateToView(t),
        seriesName: t.series_id ? seriesMap.get(t.series_id) ?? '' : '通用',
      }))
      .sort((a, b) => {
        const aMine = m.series_id && a.seriesId === m.series_id ? 0 : a.isGeneral ? 2 : 1;
        const bMine = m.series_id && b.seriesId === m.series_id ? 0 : b.isGeneral ? 2 : 1;
        if (aMine !== bMine) return aMine - bMine;
        if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
        return String(a.name).localeCompare(String(b.name), 'zh-CN');
      });

    const quality = row?.quality_json && row.quality_json !== '{}' ? parseJson<QualityReport | null>(row.quality_json, null) : null;
    const cfg = this.core.settings.getMinutes();

    return {
      isOrganizer: m.organizer_id === user.id,
      meetingDateYmd: this.meetingDateParts(m).meetingDateYmd,
      series: series
        ? {
            id: series.id,
            name: series.name,
            redheadTitle: series.redhead_title,
            issueDept: series.issue_dept,
            docNoPrefix: series.doc_no_prefix,
            defaultTemplateId: series.default_template_id,
            isPreset: Boolean(series.is_preset),
          }
        : null,
      template: {
        autoGenerate: cfg.autoGenerate,
        systemPrompt: cfg.systemPrompt,
        aiReviewEnabled: cfg.aiReviewEnabled,
        generalTemplateId: GENERAL_TEMPLATE_ID,
      },
      availableTemplates,
      defaultTemplateId,
      minutes: row
        ? {
            status: row.status,
            title: row.title,
            doc: doc
              ? {
                  title: doc.title,
                  docNo: doc.docNo ?? '',
                  redheadTitle: doc.redheadTitle || (spec.redheadEnabled ? (series?.redhead_title || `${this.core.settings.getOrg().name}会议纪要`) : ''),
                  blocks: doc.blocks,
                }
              : null,
            decoratedBlocks,
            spec,
            layout,
            templateId: tpl?.id || row.template_id || '',
            templateName: tpl?.name || '通用会议纪要模板',
            reviewStatus: row.review_status || 'draft',
            quality,
            markdown: row.markdown,
            provider: row.provider,
            providerText: providerDisplayText(row),
            modelVersion: row.model_version,
            edited: Boolean(row.edited),
            uploadedRevision: row.revised_docx && row.revised_filename ? { filename: row.revised_filename } : null,
            version: row.version,
            errorMessage: row.error_message,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            hasContent: Boolean(doc),
          }
        : null,
    };
  }

  /** Upload a locally revised minutes file (downloaded Word -> edited locally -> uploaded -> confirmed). */
  uploadRevised(user: SessionUser, meetingId: string, filename: string, buffer: Buffer): Record<string, unknown> {
    const m = requireMeetingAccess(this.core, user, meetingId, { organizerOnly: true });
    const row = this.getRow(meetingId);
    const base = this.docFromRow(row, m.title);
    if (!row || !base) throw badRequest('尚未生成会议纪要，请先生成并下载纪要后再上传修改稿');
    if (row.status === 'pending' || row.status === 'running') {
      throw conflict('会议纪要正在生成中，请等待生成完成后再上传修改稿');
    }

    const ext = (filename.toLowerCase().split('.').pop() || '').trim();
    let docxBuf: Buffer;
    let text = '';
    let paragraphs: string[] = [];
    try {
      if (ext === 'docx') {
        if (!(buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b)) {
          throw new BadFileError('DOCX 文件格式无效，请上传从系统下载后修改的 Word 文件');
        }
        const parsed = extractDocxText(buffer);
        docxBuf = Buffer.from(buffer);
        text = parsed.text;
        paragraphs = parsed.paragraphs;
      } else if (ext === 'doc' || ext === 'wps') {
        docxBuf = convertOfficeToDocx(filename, buffer);
        const parsed = extractDocxText(docxBuf);
        text = parsed.text;
        paragraphs = parsed.paragraphs;
      } else if (ext === 'txt') {
        const raw = buffer.toString('utf8').replace(/^\uFEFF/, '');
        if (raw.includes('\u0000')) throw new BadFileError('TXT 文件包含无法识别的内容');
        paragraphs = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        text = paragraphs.join('\n');
        docxBuf = buildDocx(
          [
            { type: 'title', text: base.title },
            ...paragraphs.map((p) => ({ type: 'paragraph' as const, text: p })),
          ],
          { title: base.title },
        );
      } else {
        throw new BadFileError('修改稿仅支持 DOCX、DOC、WPS 或 TXT 文件');
      }
    } catch (e) {
      if (e instanceof BadFileError) throw badRequest(e.message, 'invalid_file');
      throw e;
    }

    if (text.trim().length < 5 || paragraphs.length === 0) {
      throw badRequest('上传的文件未提取到有效纪要文字，请核对文件内容', 'invalid_file');
    }

    const tpl = this.resolveMinutesTemplate(row, m);
    const spec = templateSpec(tpl);
    const normTitle = base.title.replace(/\s+/g, '');
    const bodyLines = paragraphs.filter((p, i) => !(i === 0 && p.replace(/\s+/g, '') === normTitle));
    const bodyForCheck = bodyLines.length ? bodyLines : paragraphs;
    const next: MinutesDoc = {
      ...base,
      blocks: bodyForCheck.map((line, i) => ({ id: `up${i + 1}`, kind: 'paragraph', text: line })),
    };
    const prevQuality = row.quality_json && row.quality_json !== '{}' ? parseJson<QualityReport | null>(row.quality_json, null) : null;
    const qctx = this.buildQualityContext(meetingId, m, tpl, spec);
    // 上传稿的字体/层级排版由用户本地 Word 控制，质检仅针对文本中的占位符、待定项、口语等规则项
    const quality = runQualityCheck(next, { ...spec, leadEnabled: false }, {
      ...qctx,
      aiReviewed: false,
      previousReviewSummary: prevQuality?.aiReviewSummary || '',
      manualEdited: true,
    });
    const markdown = `${base.title}\n\n${bodyForCheck.join('\n\n')}\n`;
    const now = nowIso(this.core.now());

    this.core.db.run(
      `UPDATE meeting_minutes SET status = 'ready', title = ?, doc_json = ?, markdown = ?, review_status = 'draft', quality_json = ?,
       revised_docx = ?, revised_filename = ?, revised_text = ?, edited = 1, version = version + 1, error_message = NULL, updated_at = ?
       WHERE meeting_id = ?`,
      base.title,
      JSON.stringify(next),
      markdown,
      JSON.stringify(quality),
      docxBuf,
      filename.slice(0, 200),
      bodyForCheck.join('\n'),
      now,
      meetingId,
    );
    this.core.audit(user.id, 'minutes.uploaded_revision', 'meeting', meetingId, {
      version: row.version + 1,
      filename: filename.slice(0, 200),
      bytes: docxBuf.length,
      paragraphs: bodyForCheck.length,
    });
    return this.view(user, meetingId);
  }

  setReviewStatus(user: SessionUser, meetingId: string, confirm: boolean): Record<string, unknown> {
    requireMeetingAccess(this.core, user, meetingId, { organizerOnly: true });
    const row = this.getRow(meetingId);
    if (!row || !this.docFromRow(row, meetingId)) throw notFound('尚未生成会议纪要，无法确认定稿');
    const now = nowIso(this.core.now());
    this.core.db.run('UPDATE meeting_minutes SET review_status = ?, updated_at = ? WHERE meeting_id = ?', confirm ? 'confirmed' : 'draft', now, meetingId);
    this.core.audit(user.id, confirm ? 'minutes.confirmed' : 'minutes.reopened', 'meeting', meetingId, { version: row.version });
    return this.view(user, meetingId);
  }

  exportBuffer(user: SessionUser, meetingId: string, format: 'docx' | 'md'): { buffer: Buffer; filename: string; mime: string } {
    const m = requireMeetingAccess(this.core, user, meetingId);
    const row = this.getRow(meetingId);
    const doc = this.docFromRow(row, m.title);
    if (!row || !doc) throw notFound('会议纪要尚未生成，请先生成会议纪要');
    const tpl = this.resolveMinutesTemplate(row, m);
    const spec = templateSpec(tpl);
    const layout = templateLayout(tpl);
    const dates = this.meetingDateParts(m);
    const org = this.core.settings.getOrg();
    const header = this.resolveHeaderFields(m, tpl, spec, org.name, dates.meetingDateYmd);

    const safeName = (doc.title || '会议纪要').replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 80);
    const draftSuffix = row.review_status === 'confirmed' ? '' : '（草稿）';
    if (format === 'md') {
      const mdText = row.revised_docx && row.revised_text
        ? `${doc.title}\n\n${row.revised_text.split('\n').join('\n\n')}\n`
        : docToMarkdown(doc, spec);
      return {
        buffer: Buffer.from(mdText, 'utf8'),
        filename: `${safeName}${draftSuffix}.md`,
        mime: 'text/markdown; charset=utf-8',
      };
    }
    // 有上传修改稿时，Word 导出原样返回用户上传的文件字节，完整保留本地排版/红头/表格
    if (row.revised_docx) {
      return {
        buffer: Buffer.from(row.revised_docx),
        filename: `${safeName}${draftSuffix}.docx`,
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      };
    }
    const ctx: RenderContext = {
      orgName: org.name,
      docNoText: header.docNo || defaultDocNoText(header.docNoPrefix, dates.meetingDateYmd),
      redheadTitle: doc.redheadTitle?.trim() || header.redheadTitle || `${org.name}会议纪要`,
      meetingDateYmd: dates.meetingDateYmd,
      issueDept: header.issueDept,
    };
    const buf = renderMinutesDocx(doc, spec, layout, ctx, tpl?.master_docx ?? null);
    return {
      buffer: buf,
      filename: `${safeName}${draftSuffix}.docx`,
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    };
  }

  /** Kept for compatibility with the legacy /api/minutes/template/parse endpoint. */
  async parseTemplateUpload(filename: string, buffer: Buffer): Promise<string> {
    const src = await readTemplateSource(filename, buffer);
    return src.text.slice(0, 20000);
  }

  // ---------------- template CRUD / extraction wrappers ----------------

  listTemplates(user: SessionUser, seriesId?: string | null): (TemplateView & { seriesName: string; canManage: boolean })[] {
    if (seriesId) {
      const s = this.core.directory.getSeriesRow(seriesId);
      if (!s) throw notFound('会议系列不存在');
      if (!this.core.directory.canViewSeries(user, s)) throw badRequest('没有权限查看该会议系列的模板');
    }
    const seriesMap = new Map<string, string>();
    for (const s of this.core.directory.listSeriesAccessible(user.id, user.isAdmin)) seriesMap.set(s.id, s.name);
    return listTemplatesForUser(this.core, user, seriesId === undefined ? undefined : seriesId ?? '').map((r) => ({
      ...templateToView(r),
      seriesName: r.series_id ? seriesMap.get(r.series_id) ?? '' : '通用',
      canManage: canManageTemplate(this.core, user, r),
    }));
  }

  async createTemplate(user: SessionUser, input: TemplateUpsertInput): Promise<TemplateView> {
    const row = await createTemplateRecord(this.core, user, input);
    return templateToView(row);
  }

  async updateTemplate(user: SessionUser, id: string, input: TemplateUpsertInput): Promise<TemplateView> {
    const row = await updateTemplateRecord(this.core, user, id, input);
    return templateToView(row);
  }

  deleteTemplate(user: SessionUser, id: string): void {
    deleteTemplateRecord(this.core, user, id);
  }

  async extractTemplate(
    user: SessionUser,
    opts: { filename?: string; buffer?: Buffer | null; pastedText?: string; hintName?: string },
  ): Promise<Record<string, unknown>> {
    const draft = await extractDraftForUser(this.core, user, opts);
    const { masterDocx, ...rest } = draft;
    return {
      ...rest,
      hasMaster: Boolean(masterDocx),
      masterBase64: masterDocx ? masterDocx.toString('base64') : '',
    };
  }

  async uploadTemplateMaster(
    user: SessionUser,
    id: string,
    filename: string,
    buffer: Buffer,
    opts: { applyDetectedLayout?: boolean } = {},
  ): Promise<TemplateView> {
    if (buffer.length > 10 * 1024 * 1024) throw badRequest('母版文件不能超过 10MB');
    const src = await readTemplateSource(filename, buffer);
    const masterDocx = src.masterDocx;
    if (!masterDocx) throw badRequest('仅支持 .docx、.doc、.wps 格式的 Word 母版文件');
    const row = await updateTemplateRecord(this.core, user, id, {
      masterBase64: masterDocx.toString('base64'),
      masterFilename: filename.toLowerCase().endsWith('.docx') ? filename : filename.replace(/\.(doc|wps)$/i, '.docx'),
      ...(opts.applyDetectedLayout !== false ? { layout: src.layout } : {}),
    });
    return templateToView(row);
  }
}
