import type { Core } from '../core.ts';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { dateInTz, isValidDateStr, nowIso } from '../lib/time.ts';
import { parseJson } from '../db/database.ts';
import { canViewItemFull, getMeetingRow, isMeetingParticipant } from './access.ts';
import type { SessionUser } from './directory.ts';
import type { AgendaRow, CandidateRow, ItemRow, MaterialRow, MeetingRow, PublicSummaryRow, RefRow, SegmentRow } from './rows.ts';

export interface MeetingCreateInput {
  title: string;
  startedAt: string;
  teamId?: string | null;
  seriesId?: string | null;
  participantIds?: string[];
  agendas?: { title: string; content?: string }[];
}

function parseStartedAt(v: unknown): string {
  if (typeof v !== 'string' || !v.trim()) throw badRequest('请填写会议时间');
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw badRequest('会议时间格式无效');
  return d.toISOString();
}

export class MeetingsService {
  core: Core;

  constructor(core: Core) {
    this.core = core;
  }

  private validateRefs(teamId: string | null | undefined, seriesId: string | null | undefined, userId: string): { teamId: string | null; seriesId: string | null } {
    let t: string | null = null;
    if (teamId) {
      const team = this.core.db.get('SELECT id FROM teams WHERE id = ?', teamId);
      if (!team) throw badRequest('所属团队不存在');
      t = teamId;
    }
    let s: string | null = null;
    if (seriesId) {
      const accessible = this.core.directory.listSeriesAccessible(userId, false).some((x) => x.id === seriesId);
      if (!accessible) throw badRequest('会议系列不存在或无权使用');
      s = seriesId;
    }
    return { teamId: t, seriesId: s };
  }

  private validateParticipants(ids: unknown): string[] {
    if (!Array.isArray(ids)) return [];
    const out: string[] = [];
    for (const id of ids) {
      if (typeof id !== 'string') continue;
      const u = this.core.db.get<{ id: string; active: number }>('SELECT id, active FROM users WHERE id = ?', id);
      if (!u) throw badRequest('参会人不存在');
      if (!u.active) continue;
      if (!out.includes(id)) out.push(id);
    }
    return out;
  }

  createMeeting(user: SessionUser, input: MeetingCreateInput): MeetingRow {
    const title = String(input.title ?? '').trim();
    if (!title) throw badRequest('请填写会议主题');
    if (title.length > 160) throw badRequest('会议主题过长');
    const startedAt = parseStartedAt(input.startedAt);
    const { teamId, seriesId } = this.validateRefs(input.teamId ?? null, input.seriesId ?? null, user.id);
    const participantIds = new Set(this.validateParticipants(input.participantIds ?? []));
    participantIds.add(user.id);
    const id = newId('m');
    const now = nowIso(this.core.now());
    this.core.db.tx(() => {
      this.core.db.run(
        'INSERT INTO meetings(id, title, started_at, team_id, series_id, organizer_id, created_by, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id,
        title,
        startedAt,
        teamId,
        seriesId,
        user.id,
        user.id,
        now,
        now,
      );
      for (const uid of participantIds) {
        this.core.db.run('INSERT INTO meeting_participants(meeting_id, user_id) VALUES(?, ?)', id, uid);
      }
      this.replaceAgendas(id, input.agendas ?? []);
    });
    this.core.audit(user.id, 'meeting.create', 'meeting', id, { title });
    return getMeetingRow(this.core, id);
  }

  private replaceAgendas(meetingId: string, agendas: { title: string; content?: string }[]): void {
    this.core.db.run('DELETE FROM agenda_topics WHERE meeting_id = ?', meetingId);
    let pos = 0;
    for (const a of agendas) {
      const title = typeof a?.title === 'string' ? a.title.trim() : '';
      if (!title) continue;
      this.core.db.run(
        'INSERT INTO agenda_topics(id, meeting_id, position, title, content, created_at) VALUES(?, ?, ?, ?, ?, ?)',
        newId('ag'),
        meetingId,
        pos++,
        title.slice(0, 200),
        typeof a.content === 'string' ? a.content.trim().slice(0, 5000) : '',
        nowIso(this.core.now()),
      );
    }
  }

  updateMeeting(user: SessionUser, meetingId: string, patch: Record<string, unknown>): MeetingRow {
    const meeting = this.requireOrganizer(user, meetingId);
    let title = meeting.title;
    if (patch.title !== undefined) {
      title = String(patch.title).trim();
      if (!title) throw badRequest('请填写会议主题');
      if (title.length > 160) throw badRequest('会议主题过长');
    }
    const startedAt = patch.startedAt !== undefined ? parseStartedAt(patch.startedAt) : meeting.started_at;
    let teamId = meeting.team_id;
    let seriesId = meeting.series_id;
    if (patch.teamId !== undefined || patch.seriesId !== undefined) {
      const refs = this.validateRefs(
        patch.teamId !== undefined ? (patch.teamId as string | null) : meeting.team_id,
        patch.seriesId !== undefined ? (patch.seriesId as string | null) : meeting.series_id,
        user.id,
      );
      if (patch.teamId !== undefined) teamId = refs.teamId;
      if (patch.seriesId !== undefined) seriesId = refs.seriesId;
    }
    const now = nowIso(this.core.now());
    this.core.db.tx(() => {
      this.core.db.run(
        'UPDATE meetings SET title = ?, started_at = ?, team_id = ?, series_id = ?, updated_at = ? WHERE id = ?',
        title,
        startedAt,
        teamId,
        seriesId,
        now,
        meetingId,
      );
      if (patch.participantIds !== undefined) {
        const ids = new Set(this.validateParticipants(patch.participantIds));
        ids.add(meeting.organizer_id);
        this.core.db.run('DELETE FROM meeting_participants WHERE meeting_id = ?', meetingId);
        for (const uid of ids) this.core.db.run('INSERT INTO meeting_participants(meeting_id, user_id) VALUES(?, ?)', meetingId, uid);
      }
      if (patch.agendas !== undefined && Array.isArray(patch.agendas)) {
        this.replaceAgendas(meetingId, patch.agendas as { title: string; content?: string }[]);
      }
    });
    this.core.audit(user.id, 'meeting.update', 'meeting', meetingId, { fields: Object.keys(patch) });
    return getMeetingRow(this.core, meetingId);
  }

  requireOrganizer(user: SessionUser, meetingId: string): MeetingRow {
    const m = getMeetingRow(this.core, meetingId);
    if (m.organizer_id !== user.id) throw forbidden('仅会议组织者可执行该操作');
    return m;
  }

  /** Hard-delete a meeting that has not produced live supervision items. Protects published items and running jobs. */
  deleteMeeting(user: SessionUser, meetingId: string): { ok: true; title: string } {
    const m = this.requireOrganizer(user, meetingId);
    const linkedItems = this.core.db.get<{ c: number }>(
      `SELECT COUNT(*) AS c FROM items
       WHERE source_meeting_id = ? OR source_candidate_id IN (SELECT id FROM candidates WHERE meeting_id = ?)`,
      meetingId,
      meetingId,
    )?.c ?? 0;
    if (linkedItems > 0) {
      throw conflict(`该会议已关联 ${linkedItems} 条督办事项，不能直接删除会议。请先处理或删除对应督办事项，或保留会议作为来源记录。`, 'meeting_has_items');
    }
    const activeMaterials = this.core.db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM materials WHERE meeting_id = ? AND status IN ('pending','processing','retrying')",
      meetingId,
    )?.c ?? 0;
    const activeRuns = this.core.db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM extraction_runs WHERE meeting_id = ? AND status IN ('pending','running')",
      meetingId,
    )?.c ?? 0;
    if (activeMaterials > 0 || activeRuns > 0) {
      throw conflict('该会议有正在进行的转写或提取任务，请等待任务完成后再删除', 'in_progress');
    }

    const materials = this.core.db.all<{ id: string; stored_path: string }>('SELECT id, stored_path FROM materials WHERE meeting_id = ?', meetingId);
    const matIds = new Set(materials.map((x) => x.id));
    const runIds = new Set(this.core.db.all<{ id: string }>('SELECT id FROM extraction_runs WHERE meeting_id = ?', meetingId).map((r) => r.id));
    const now = nowIso(this.core.now());

    this.core.db.tx(() => {
      // item_feedback belongs to items (may belong to other meetings): keep feedback but detach this meeting reference.
      this.core.db.run('UPDATE item_feedback SET meeting_id = NULL WHERE meeting_id = ?', meetingId);
      // Cancel pending reminder emails/outbox entries for this meeting so they cannot be sent after deletion.
      this.core.db.run(
        "UPDATE notification_outbox SET status = 'cancelled', last_error = '所属会议已删除，取消发送' WHERE status = 'pending' AND meeting_id = ?",
        meetingId,
      );
      this.core.db.run('DELETE FROM notifications WHERE meeting_id = ?', meetingId);

      const pendingJobs = this.core.db.all<{ id: string; payload: string }>(
        "SELECT id, payload FROM background_jobs WHERE status IN ('pending','retrying')",
      );
      for (const j of pendingJobs) {
        const p = parseJson<{ materialId?: string; meetingId?: string; runId?: string }>(j.payload, {});
        const hit =
          (p.meetingId != null && p.meetingId === meetingId) ||
          (p.materialId != null && matIds.has(p.materialId)) ||
          (p.runId != null && runIds.has(p.runId));
        if (hit) {
          this.core.db.run(
            "UPDATE background_jobs SET status = 'cancelled', last_error = '所属会议已删除', updated_at = ? WHERE id = ?",
            now,
            j.id,
          );
        }
      }

      this.core.db.run('DELETE FROM meetings WHERE id = ?', meetingId);
    });

    // Remove physical uploaded files after the database transaction has committed.
    for (const mt of materials) this.core.materials.deleteStored(mt.stored_path);

    this.core.audit(user.id, 'meeting.delete', 'meeting', meetingId, { title: m.title, materialCount: materials.length });
    return { ok: true, title: m.title };
  }

  listMeetings(user: SessionUser, query: { seriesId?: string; teamId?: string; from?: string; to?: string; q?: string }): Record<string, unknown>[] {
    const tz = this.core.settings.getOrg().timezone;
    const rows = this.core.db.all<MeetingRow & { team_name: string | null; series_name: string | null; organizer_name: string }>(
      `SELECT m.*, t.name AS team_name, s.name AS series_name, u.display_name AS organizer_name
       FROM meetings m
       LEFT JOIN teams t ON t.id = m.team_id
       LEFT JOIN meeting_series s ON s.id = m.series_id
       JOIN users u ON u.id = m.organizer_id
       WHERE (m.organizer_id = ? OR EXISTS (SELECT 1 FROM meeting_participants mp WHERE mp.meeting_id = m.id AND mp.user_id = ?))
       ORDER BY m.started_at DESC`,
      user.id,
      user.id,
    );
    const q = query.q?.trim().toLowerCase();
    const out: Record<string, unknown>[] = [];
    for (const m of rows) {
      if (query.seriesId && m.series_id !== query.seriesId) continue;
      if (query.teamId && m.team_id !== query.teamId) continue;
      const localDate = dateInTz(m.started_at, tz);
      if (query.from && localDate < query.from) continue;
      if (query.to && localDate > query.to) continue;
      if (q && !m.title.toLowerCase().includes(q)) continue;
      const counts = this.core.db.get<{ total: number; published: number; drafts: number }>(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END) AS published, SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END) AS drafts FROM candidates WHERE meeting_id = ?`,
        m.id,
      );
      const mats = this.core.db.all<{ kind: string; status: string }>('SELECT kind, status FROM materials WHERE meeting_id = ?', m.id);
      const participantCount = this.core.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM meeting_participants WHERE meeting_id = ?', m.id)?.c ?? 0;
      const refCount = this.core.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM meeting_item_refs WHERE meeting_id = ?', m.id)?.c ?? 0;
      out.push({
        id: m.id,
        title: m.title,
        startedAt: m.started_at,
        localDate,
        teamId: m.team_id,
        teamName: m.team_name,
        seriesId: m.series_id,
        seriesName: m.series_name,
        organizerId: m.organizer_id,
        organizerName: m.organizer_name,
        role: m.organizer_id === user.id ? 'organizer' : 'participant',
        participantCount,
        publishedCount: counts?.published ?? 0,
        draftCount: counts?.drafts ?? 0,
        materialCount: mats.length,
        audioStatus: mats.filter((x) => x.kind === 'audio').map((x) => x.status),
        refCount,
        createdAt: m.created_at,
      });
    }
    out.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
    return out;
  }

  getMeetingDetail(user: SessionUser, meetingId: string): Record<string, unknown> {
    const m = getMeetingRow(this.core, meetingId);
    const isOrganizer = m.organizer_id === user.id;
    if (!isOrganizer && !isMeetingParticipant(this.core, meetingId, user.id)) throw forbidden('没有权限访问该会议');
    const tz = this.core.settings.getOrg().timezone;
    const team = m.team_id ? this.core.db.get<{ name: string }>('SELECT name FROM teams WHERE id = ?', m.team_id) : undefined;
    const series = m.series_id ? this.core.db.get<{ name: string }>('SELECT name FROM meeting_series WHERE id = ?', m.series_id) : undefined;
    const organizer = this.core.db.get<{ id: string; display_name: string }>('SELECT id, display_name FROM users WHERE id = ?', m.organizer_id);
    const participants = this.core.db.all<{ id: string; username: string; display_name: string }>(
      `SELECT u.id, u.username, u.display_name FROM meeting_participants p JOIN users u ON u.id = p.user_id WHERE p.meeting_id = ? ORDER BY u.display_name ASC`,
      meetingId,
    );
    const agendas = this.core.db.all<AgendaRow>('SELECT * FROM agenda_topics WHERE meeting_id = ? ORDER BY position ASC, created_at ASC', meetingId);
    const materials = this.core.db.all<MaterialRow>('SELECT * FROM materials WHERE meeting_id = ? ORDER BY created_at ASC', meetingId);
    const segments = this.core.db.all<SegmentRow>('SELECT * FROM transcript_segments WHERE meeting_id = ? ORDER BY material_id, seq ASC, start_ms ASC', meetingId);
    const userNames = new Map<string, string>();
    for (const u of this.core.db.all<{ id: string; display_name: string }>('SELECT id, display_name FROM users')) userNames.set(u.id, u.display_name);
    const matches = new Set(this.core.db.all<{ user_id: string }>('SELECT user_id FROM voiceprint_templates WHERE status = ?', 'active').map((r) => r.user_id));
    const materialViews = materials.map((mat) => {
      const pending = this.core.db.all<{ created_at: string }>(
        "SELECT created_at FROM background_jobs WHERE type = 'transcribe' AND status IN ('pending','running') ORDER BY run_after ASC",
      );
      let queuePosition: number | null = null;
      if (mat.kind === 'audio' && ['pending', 'retrying'].includes(mat.status)) {
        const idx = pending.findIndex((j) => j.created_at >= mat.created_at);
        queuePosition = idx >= 0 ? idx + 1 : pending.length + (mat.status === 'pending' ? 1 : 0);
      }
      return {
        id: mat.id,
        meetingId: mat.meeting_id,
        kind: mat.kind,
        originalFilename: mat.original_filename,
        mimeType: mat.mime_type,
        sizeBytes: mat.size_bytes,
        status: mat.status,
        errorMessage: mat.error_message,
        progress: mat.progress,
        engine: mat.engine,
        provider: mat.provider,
        durationMs: mat.duration_ms,
        uploaderId: mat.uploader_id,
        uploadedByName: userNames.get(mat.uploader_id) ?? '',
        queuePosition,
        createdAt: mat.created_at,
        updatedAt: mat.updated_at,
      };
    });
    const segmentViews = segments.map((s) => ({
      id: s.id,
      materialId: s.material_id,
      meetingId: s.meeting_id,
      seq: s.seq,
      startMs: s.start_ms,
      endMs: s.end_ms,
      speakerKey: s.speaker_key,
      speakerLabel: s.speaker_label,
      assignedUserId: s.assigned_user_id,
      suggestedUserId: s.suggested_user_id,
      suggestedName: s.suggested_user_id ? userNames.get(s.suggested_user_id) ?? null : null,
      displayName: s.display_name,
      matchStatus: s.match_status,
      matchConfidence: s.match_confidence,
      solo: Boolean(s.solo),
      text: s.text,
      originalText: s.original_text ?? null,
      textEdited: Boolean(s.original_text != null && s.original_text !== s.text),
      editable: isOrganizer,
    }));
    let candidates: unknown[] = [];
    let extractionRuns: unknown[] = [];
    if (isOrganizer) {
      const rows = this.core.db.all<CandidateRow>('SELECT * FROM candidates WHERE meeting_id = ? ORDER BY seq ASC, created_at ASC', meetingId);
      candidates = rows.map((r) => this.core.extraction.candidateView(r));
      extractionRuns = this.core.db
        .all<{ id: string; material_id: string; status: string; provider: string | null; error_message: string | null; created_at: string; finished_at: string | null }>(
          'SELECT id, material_id, status, provider, error_message, created_at, finished_at FROM extraction_runs WHERE meeting_id = ? ORDER BY created_at DESC',
          meetingId,
        )
        .map((r) => ({
          id: r.id,
          materialId: r.material_id,
          status: r.status,
          provider: r.provider,
          errorMessage: r.error_message,
          createdAt: r.created_at,
          finishedAt: r.finished_at,
        }));
    }
    const published = this.core.items.listItemsForMeeting(user, meetingId);
    const refs = this.core.db.all<RefRow & { item_title: string; item_status: string; source_meeting_title: string | null }>(
      `SELECT r.*, i.title AS item_title, i.status AS item_status, sm.title AS source_meeting_title
       FROM meeting_item_refs r
       JOIN items i ON i.id = r.item_id
       LEFT JOIN meetings sm ON sm.id = i.source_meeting_id
       WHERE r.meeting_id = ? ORDER BY r.created_at ASC`,
      meetingId,
    );
    return {
      meeting: {
        id: m.id,
        title: m.title,
        startedAt: m.started_at,
        localDate: dateInTz(m.started_at, tz),
        teamId: m.team_id,
        teamName: team?.name ?? null,
        seriesId: m.series_id,
        seriesName: series?.name ?? null,
        organizer: { id: m.organizer_id, displayName: organizer?.display_name ?? '' },
        createdAt: m.created_at,
        updatedAt: m.updated_at,
      },
      accessLevel: isOrganizer ? 'organizer' : 'participant',
      isOrganizer,
      canManage: isOrganizer,
      participants: participants.map((p) => ({
        id: p.id,
        username: p.username,
        displayName: p.display_name,
        hasVoiceprint: matches.has(p.id),
      })),
      agendas: agendas.map((a) => ({ id: a.id, position: a.position, title: a.title, content: a.content })),
      materials: materialViews,
      segments: segmentViews,
      candidates,
      extractionRuns,
      publishedItems: published,
      refs: refs.map((r) => ({
        id: r.id,
        meetingId: r.meeting_id,
        itemId: r.item_id,
        itemTitle: r.item_title,
        itemStatus: r.item_status,
        summary: r.summary_snapshot,
        progressConfirmedAt: r.progress_confirmed_at,
        sourceMeetingTitle: r.source_meeting_title,
        addedBy: r.added_by,
        createdAt: r.created_at,
      })),
      timezone: tz,
    };
  }

  /** Open items organized/fully visible to user from same-series meetings first, plus other accessible items, for cross-meeting references. */
  listReferenceCandidates(user: SessionUser, meetingId: string): Record<string, unknown>[] {
    const meeting = this.requireOrganizer(user, meetingId);
    const rows = this.core.db.all<ItemRow & { source_series_id: string | null; source_meeting_title: string | null; owner_name: string }>(
      `SELECT i.*, m.series_id AS source_series_id, m.title AS source_meeting_title, u.display_name AS owner_name
       FROM items i
       LEFT JOIN meetings m ON m.id = i.source_meeting_id
       LEFT JOIN users u ON u.id = i.owner_id
       WHERE i.status IN ('in_progress','pending_acceptance','pending_review')
         AND (i.organizer_id = ? OR i.owner_id = ? OR COALESCE(i.reviewer_id, i.organizer_id) = ?)`,
      user.id,
      user.id,
      user.id,
    );
    const existing = new Set(
      this.core.db.all<{ item_id: string }>('SELECT item_id FROM meeting_item_refs WHERE meeting_id = ?', meetingId).map((r) => r.item_id),
    );
    const out: Record<string, unknown>[] = [];
    for (const r of rows) {
      if (existing.has(r.id)) continue;
      if (r.source_meeting_id === meetingId) continue;
      const sameSeries = Boolean(meeting.series_id && r.source_series_id === meeting.series_id);
      out.push({
        id: r.id,
        title: r.title,
        requirement: r.requirement,
        ownerId: r.owner_id,
        ownerName: r.owner_name,
        organizerId: r.organizer_id,
        dueDate: r.due_date,
        status: r.status,
        publicSummary: r.public_summary,
        progressConfirmedAt: r.progress_confirmed_at,
        sourceMeetingId: r.source_meeting_id,
        sourceMeetingTitle: r.source_meeting_title,
        sourceSeriesId: r.source_series_id,
        sameSeries,
        priority: sameSeries ? 0 : 1,
      });
    }
    out.sort((a, b) => Number(a.priority) - Number(b.priority) || String(a.dueDate).localeCompare(String(b.dueDate)));
    return out;
  }

  addItemRef(user: SessionUser, meetingId: string, input: { itemId: string; summary?: string }): RefRow {
    const meeting = this.requireOrganizer(user, meetingId);
    const item = this.core.db.get<ItemRow>('SELECT * FROM items WHERE id = ?', input.itemId);
    if (!item) throw notFound('事项不存在');
    if (!canViewItemFull(this.core, user.id, item)) throw forbidden('只能引用你有权查看的事项');
    if (item.source_meeting_id === meetingId) throw badRequest('不能引用本会议自身的事项');
    const existing = this.core.db.get<RefRow>('SELECT * FROM meeting_item_refs WHERE meeting_id = ? AND item_id = ?', meetingId, item.id);
    if (existing) throw conflict('该事项已引用到本次会议', 'ref_exists');
    const now = nowIso(this.core.now());
    const result = this.core.db.tx(() => {
      let summaryId: string | null = null;
      let summaryText: string;
      let confirmedAt: string;
      if (typeof input.summary === 'string' && input.summary.trim()) {
        summaryText = input.summary.trim().slice(0, 2000);
        const verRow = this.core.db.get<{ m: number }>('SELECT COALESCE(MAX(version), 0) AS m FROM item_public_summaries WHERE item_id = ?', item.id);
        summaryId = newId('ps');
        confirmedAt = now;
        this.core.db.run(
          'INSERT INTO item_public_summaries(id, item_id, version, summary, progress_confirmed_at, approved_by, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
          summaryId,
          item.id,
          (verRow?.m ?? 0) + 1,
          summaryText,
          confirmedAt,
          user.id,
          now,
        );
        this.core.db.run(
          'UPDATE items SET public_summary = ?, public_summary_updated_at = ?, progress_confirmed_at = ?, updated_at = ? WHERE id = ?',
          summaryText,
          now,
          confirmedAt,
          now,
          item.id,
        );
      } else {
        const latest = this.core.db.get<PublicSummaryRow>(
          'SELECT * FROM item_public_summaries WHERE item_id = ? ORDER BY version DESC LIMIT 1',
          item.id,
        );
        if (latest) {
          summaryId = latest.id;
          summaryText = latest.summary;
          confirmedAt = latest.progress_confirmed_at;
        } else {
          summaryText = item.public_summary || `【AI整理】${item.title}。当前状态：${item.status}。`;
          confirmedAt = item.progress_confirmed_at ?? now;
        }
      }
      const id = newId('ref');
      this.core.db.run(
        'INSERT INTO meeting_item_refs(id, meeting_id, item_id, summary_id, summary_snapshot, progress_confirmed_at, added_by, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
        id,
        meetingId,
        item.id,
        summaryId,
        summaryText,
        confirmedAt,
        user.id,
        now,
      );
      return this.core.db.get<RefRow>('SELECT * FROM meeting_item_refs WHERE id = ?', id)!;
    });
    this.core.audit(user.id, 'meeting.add_ref', 'meeting', meetingId, { itemId: item.id });
    return result;
  }
}
