import path from 'node:path';
import type { Core } from '../core.ts';
import { parseJson } from '../db/database.ts';
import { BadFileError } from '../lib/fileerrors.ts';
import { extractTextFile, isSupportedEvidenceText, mimeFor } from '../lib/docparse.ts';
import { AppError, ProviderError, badRequest, conflict, forbidden, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { dateInTz, diffDays, isValidDateStr, nowIso } from '../lib/time.ts';
import { createActiveTextProvider } from '../providers/text/index.ts';
import type { SummarizeInput } from '../providers/text/types.ts';
import type { UploadedFile } from '../lib/http.ts';
import {
  canAccessMeeting,
  canViewItemFull,
  canViewItemPublic,
  effectiveReviewerId,
  getItemRow,
  itemAccessLevel,
  publicItemView,
  requireMeetingAccess,
} from './access.ts';
import type { SessionUser } from './directory.ts';
import type {
  CandidateRow,
  EvidenceRow,
  ExtensionRow,
  FeedbackRow,
  ItemEventRow,
  ItemRow,
  MeetingRow,
  PublicSummaryRow,
  SegmentRow,
  SubmissionRow,
} from './rows.ts';

export interface TimelineView {
  id: string;
  type: string;
  actorId: string | null;
  actorName: string;
  payload: Record<string, unknown>;
  reason: string | null;
  createdAt: string;
}

export class ItemsService {
  core: Core;

  constructor(core: Core) {
    this.core = core;
  }

  private userName(id: string | null | undefined): string {
    if (!id) return '';
    return this.core.db.get<{ display_name: string }>('SELECT display_name FROM users WHERE id = ?', id)?.display_name ?? '';
  }

  private bumpVersion(itemId: string, now: string): void {
    this.core.db.run('UPDATE items SET version = version + 1, updated_at = ? WHERE id = ?', now, itemId);
  }

  private addEvent(itemId: string, actorId: string | null, type: string, payload: Record<string, unknown>, reason: string | null = null, at?: string): void {
    this.core.db.run(
      'INSERT INTO item_events(id, item_id, actor_id, type, payload, reason, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
      newId('ev'),
      itemId,
      actorId,
      type,
      JSON.stringify(payload),
      reason,
      at ?? nowIso(this.core.now()),
    );
  }

  private fireDispatch(): void {
    void this.core.notifications.dispatchPending().catch(() => undefined);
  }

  private itemFlags(item: ItemRow): { overdue: boolean; dueSoon: boolean; daysLeft: number } {
    const tz = this.core.settings.getOrg().timezone;
    const today = dateInTz(this.core.now(), tz);
    const days = diffDays(item.due_date, today);
    const active = item.status === 'in_progress';
    return {
      overdue: active && days < 0,
      dueSoon: active && days >= 0 && days <= 1,
      daysLeft: days,
    };
  }

  itemBasic(item: ItemRow): Record<string, unknown> {
    const flags = this.itemFlags(item);
    const ownerName = this.userName(item.owner_id);
    const organizerName = this.userName(item.organizer_id);
    const reviewerName = this.userName(effectiveReviewerId(item));
    const meeting = item.source_meeting_id ? this.core.db.get<{ title: string }>('SELECT title FROM meetings WHERE id = ?', item.source_meeting_id) : undefined;
    return {
      id: item.id,
      title: item.title,
      requirement: item.requirement,
      status: item.status,
      blocked: Boolean(item.blocked),
      blockedNote: item.blocked_note,
      ownerId: item.owner_id,
      ownerName,
      organizerId: item.organizer_id,
      organizerName,
      reviewerId: effectiveReviewerId(item),
      reviewerName,
      originalDueDate: item.original_due_date,
      dueDate: item.due_date,
      acceptanceCriteria: parseJson<string[]>(item.acceptance_criteria, []),
      sourceMeetingId: item.source_meeting_id,
      sourceMeetingTitle: meeting?.title ?? null,
      publicSummary: item.public_summary,
      progressConfirmedAt: item.progress_confirmed_at,
      publicSummaryUpdatedAt: item.public_summary_updated_at,
      closedAt: item.closed_at,
      closeReason: item.close_reason,
      reopenCount: item.reopen_count,
      cycle: item.cycle,
      latestSubmissionId: item.latest_submission_id,
      version: item.version,
      createdAt: item.created_at,
      updatedAt: item.updated_at,
      ...flags,
    };
  }

  // ---------------- publish ----------------

  publishCandidate(
    user: SessionUser,
    candidateId: string,
    input: { reviewerId?: string | null; originExcerpt?: string[]; publicSummary?: string } = {},
  ): { itemId: string; idempotent: boolean } {
    const candidate = this.core.extraction.requireCandidate(candidateId);
    const meeting = requireMeetingAccess(this.core, user, candidate.meeting_id, { organizerOnly: true });
    if (candidate.status === 'published') {
      if (candidate.published_item_id) return { itemId: candidate.published_item_id, idempotent: true };
      throw conflict('候选事项已发布但缺少关联事项记录', 'inconsistent_state');
    }
    if (candidate.status !== 'draft') throw conflict('该候选事项已被忽略或合并，无法发布', 'not_draft');
    const errors = this.core.extraction.validateCandidate(candidate);
    if (errors.length > 0) {
      throw new AppError(400, '候选事项信息不完整，不能发布：' + errors.map((e) => e.message).join('；'), 'publish_incomplete', { errors });
    }
    let reviewerId = meeting.organizer_id;
    if (input.reviewerId !== undefined && input.reviewerId !== null && input.reviewerId !== '') {
      const r = this.core.db.get<{ id: string; active: number }>('SELECT id, active FROM users WHERE id = ?', input.reviewerId);
      if (!r || !r.active) throw badRequest('指定的复核人不存在或已停用');
      reviewerId = r.id;
    }
    const criteria = parseJson<string[]>(candidate.acceptance_criteria, []);
    const publicSummary =
      (typeof input.publicSummary === 'string' && input.publicSummary.trim()) ||
      candidate.public_summary.trim() ||
      `【AI整理】${candidate.title}。负责人：${this.userName(candidate.owner_user_id)}；截止：${candidate.due_date}。`;
    const segs = this.core.db.all<SegmentRow>('SELECT * FROM transcript_segments WHERE meeting_id = ?', meeting.id);
    const storedQuotes = parseJson<{ quote: string; segmentId?: string; segmentSeq?: number }[]>(candidate.source_quotes, []);
    let excerptQuotes: string[];
    const explicitExcerpt = Array.isArray(input.originExcerpt);
    if (explicitExcerpt) {
      excerptQuotes = (input.originExcerpt as string[]).map((q) => String(q).trim()).filter((q) => q.length > 0);
    } else {
      excerptQuotes = storedQuotes.map((q) => q.quote).slice(0, 3);
    }
    const originExcerpt: Record<string, unknown>[] = [];
    for (const q of excerptQuotes.slice(0, 5)) {
      const quote = q.slice(0, 300);
      const seg = storedQuotes.find((sq) => sq.quote === quote && sq.segmentId)
        ? segs.find((s) => s.id === storedQuotes.find((sq) => sq.quote === quote)!.segmentId)
        : segs.find((s) => s.text.includes(quote));
      if (explicitExcerpt) {
        if (!seg || !seg.text.includes(quote)) throw badRequest('相关原文片段必须逐字来自会议原文或转写稿');
      } else if (!seg || !seg.text.includes(quote)) {
        continue;
      }
      originExcerpt.push({
        quote,
        segmentId: seg?.id ?? null,
        segmentSeq: seg?.seq ?? null,
        startMs: seg?.start_ms ?? null,
        endMs: seg?.end_ms ?? null,
      });
    }

    const itemId = newId('i');
    const now = nowIso(this.core.now());
    const result = this.core.db.tx((): { itemId: string; idempotent: boolean } => {
      const cur = this.core.db.get<CandidateRow>('SELECT * FROM candidates WHERE id = ?', candidateId)!;
      if (cur.status === 'published' && cur.published_item_id) return { itemId: cur.published_item_id, idempotent: true };
      if (cur.status !== 'draft') throw conflict('该候选事项状态已变化，无法发布', 'not_draft');
      const curErrors = this.core.extraction.validateCandidate(cur);
      if (curErrors.length > 0) {
        throw new AppError(400, '候选事项信息不完整，不能发布', 'publish_incomplete', { errors: curErrors });
      }
      this.core.db.run(
        `INSERT INTO items(id, title, requirement, owner_id, organizer_id, reviewer_id, original_due_date, due_date, acceptance_criteria, status, source_meeting_id, source_candidate_id, origin_excerpt, public_summary, public_summary_updated_at, progress_confirmed_at, version, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_progress', ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        itemId,
        cur.title,
        cur.requirement,
        cur.owner_user_id!,
        meeting.organizer_id,
        reviewerId,
        cur.due_date!,
        cur.due_date!,
        JSON.stringify(criteria),
        meeting.id,
        cur.id,
        JSON.stringify(originExcerpt),
        publicSummary,
        now,
        now,
        now,
        now,
      );
      this.core.db.run(
        'INSERT INTO item_public_summaries(id, item_id, version, summary, progress_confirmed_at, approved_by, created_at) VALUES(?, ?, 1, ?, ?, ?, ?)',
        newId('ps'),
        itemId,
        publicSummary,
        now,
        user.id,
        now,
      );
      this.core.db.run(
        "UPDATE candidates SET status = 'published', published_item_id = ?, published_at = ?, published_by = ?, public_summary = ?, updated_at = ? WHERE id = ? AND status = 'draft'",
        itemId,
        now,
        user.id,
        publicSummary,
        now,
        cur.id,
      );
      this.addEvent(
        itemId,
        user.id,
        'published',
        {
          candidateId: cur.id,
          meetingId: meeting.id,
          ownerId: cur.owner_user_id,
          dueDate: cur.due_date,
          criteria,
          publicSummary,
          reviewerId,
          originExcerpt: originExcerpt.map((q) => q.quote),
        },
        null,
        now,
      );
      const rules = this.core.settings.getReminders();
      if (rules.publishNotifyOwner) {
        this.core.notifications.enqueue({
          eventType: 'published',
          itemId,
          meetingId: meeting.id,
          recipientUserId: cur.owner_user_id!,
          recipientRole: 'owner',
          version: 1,
          title: `新事项已发布：${cur.title}`,
          body: `你负责的事项「${cur.title}」已发布，截止日期 ${cur.due_date}。验收标准：${criteria.join('；')}。事项默认进入执行中，无需点击确认；有异议或困难可随时反馈。`,
          link: `/items/${itemId}`,
        });
      }
      return { itemId, idempotent: false };
    });
    if (!result.idempotent) {
      this.core.audit(user.id, 'item.publish', 'item', result.itemId, { candidateId, meetingId: meeting.id });
      this.fireDispatch();
    }
    return result;
  }

  // ---------------- lists ----------------

  listItemsForMeeting(user: SessionUser, meetingId: string): Record<string, unknown>[] {
    const meeting = requireMeetingAccess(this.core, user, meetingId);
    void meeting;
    const candidates = this.core.db.all<CandidateRow>("SELECT * FROM candidates WHERE meeting_id = ? AND status = 'published' AND published_item_id IS NOT NULL ORDER BY seq ASC", meetingId);
    const out: Record<string, unknown>[] = [];
    for (const c of candidates) {
      if (!c.published_item_id) continue;
      const item = this.core.db.get<ItemRow>('SELECT * FROM items WHERE id = ?', c.published_item_id);
      if (!item) continue;
      const full = canViewItemFull(this.core, user.id, item);
      if (full) {
        out.push({ candidateId: c.id, canViewFull: true, ...this.itemBasic(item) });
      } else {
        out.push({
          candidateId: c.id,
          canViewFull: false,
          ...publicItemView(item),
        });
      }
    }
    return out;
  }

  listItemsForScope(user: SessionUser, scope: 'owned' | 'reviewing' | 'organized'): Record<string, unknown>[] {
    let rows: ItemRow[];
    if (scope === 'owned') {
      rows = this.core.db.all<ItemRow>('SELECT * FROM items WHERE owner_id = ?', user.id);
    } else if (scope === 'reviewing') {
      rows = this.core.db.all<ItemRow>("SELECT * FROM items WHERE status = 'pending_review' AND COALESCE(reviewer_id, organizer_id) = ?", user.id);
    } else {
      rows = this.core.db.all<ItemRow>('SELECT * FROM items WHERE organizer_id = ?', user.id);
    }
    const mapped: Record<string, unknown>[] = rows.map((item) => {
      const basic = this.itemBasic(item);
      return {
        ...basic,
        role: scope,
        latestSubmissionVersion: item.latest_submission_id
          ? this.core.db.get<{ version: number }>('SELECT version FROM submissions WHERE id = ?', item.latest_submission_id)?.version ?? null
          : null,
      } as Record<string, unknown>;
    });
    const rank = (it: Record<string, unknown>): number => {
      if (it.overdue) return 0;
      if (it.dueSoon) return 1;
      return 2;
    };
    mapped.sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      const da = String(a.dueDate ?? '');
      const db = String(b.dueDate ?? '');
      if (da !== db) return da.localeCompare(db);
      return String(b.createdAt).localeCompare(String(a.createdAt));
    });
    return mapped;
  }

  dashboard(user: SessionUser): Record<string, unknown> {
    const owned = this.listItemsForScope(user, 'owned');
    const reviewing = this.listItemsForScope(user, 'reviewing');
    const organized = this.listItemsForScope(user, 'organized');
    const unread = this.core.notifications.unreadCount(user.id);
    return {
      owned,
      reviewing,
      organized,
      counts: {
        ownedActive: owned.filter((i) => !['done', 'revoked'].includes(String(i.status))).length,
        reviewing: reviewing.length,
        organizedActive: organized.filter((i) => !['done', 'revoked'].includes(String(i.status))).length,
        unreadNotifications: unread,
      },
      today: dateInTz(this.core.now(), this.core.settings.getOrg().timezone),
    };
  }

  // ---------------- detail ----------------

  getItemDetail(user: SessionUser, itemId: string): Record<string, unknown> {
    const item = getItemRow(this.core, itemId);
    const level = itemAccessLevel(this.core, user.id, item);
    if (level === 'none') throw forbidden('没有权限查看该事项');
    if (level === 'public') {
      const refs = this.core.db.all<{ meeting_id: string; title: string; summary_snapshot: string; progress_confirmed_at: string | null }>(
        `SELECT r.meeting_id, m.title, r.summary_snapshot, r.progress_confirmed_at FROM meeting_item_refs r JOIN meetings m ON m.id = r.meeting_id WHERE r.item_id = ?`,
        item.id,
      );
      return {
        accessLevel: 'public',
        ...publicItemView(item),
        references: refs.map((r) => ({ meetingId: r.meeting_id, meetingTitle: r.title, summary: r.summary_snapshot, progressConfirmedAt: r.progress_confirmed_at })),
      };
    }
    return this.fullItemDetail(user, item, level);
  }

  private fullItemDetail(user: SessionUser, item: ItemRow, level: 'full'): Record<string, unknown> {
    const ownerName = this.userName(item.owner_id);
    const organizerName = this.userName(item.organizer_id);
    const reviewerId = effectiveReviewerId(item);
    const reviewerName = this.userName(reviewerId);
    const flags = this.itemFlags(item);
    const events = this.core.db.all<ItemEventRow>('SELECT * FROM item_events WHERE item_id = ? ORDER BY created_at ASC, rowid ASC', item.id);
    const submissions = this.core.db.all<SubmissionRow>('SELECT * FROM submissions WHERE item_id = ? ORDER BY version DESC', item.id);
    const extensions = this.core.db.all<ExtensionRow>('SELECT * FROM due_extension_requests WHERE item_id = ? ORDER BY created_at DESC', item.id);
    const allFeedback = this.core.db.all<FeedbackRow>('SELECT * FROM item_feedback WHERE item_id = ? ORDER BY created_at DESC', item.id);
    const isOrganizer = item.organizer_id === user.id;
    const feedback = isOrganizer ? allFeedback : allFeedback.filter((f) => f.status === 'approved');
    const summaries = this.core.db.all<PublicSummaryRow>('SELECT * FROM item_public_summaries WHERE item_id = ? ORDER BY version DESC', item.id);
    const refs = this.core.db.all<{ meeting_id: string; title: string; summary_snapshot: string; progress_confirmed_at: string | null; organizer_id: string }>(
      `SELECT r.meeting_id, m.title, r.summary_snapshot, r.progress_confirmed_at, m.organizer_id FROM meeting_item_refs r JOIN meetings m ON m.id = r.meeting_id WHERE r.item_id = ? ORDER BY r.created_at DESC`,
      item.id,
    );
    const meeting = item.source_meeting_id ? this.core.db.get<{ id: string; title: string }>('SELECT id, title FROM meetings WHERE id = ?', item.source_meeting_id) : undefined;
    const latestSub = submissions.find((s) => s.id === item.latest_submission_id) ?? submissions[0];

    const submissionViews = submissions.map((s) => {
      const evidence = this.core.db.all<EvidenceRow>('SELECT * FROM submission_evidence WHERE submission_id = ? ORDER BY created_at ASC', s.id);
      return {
        id: s.id,
        version: s.version,
        submittedById: s.submitted_by,
        submittedByName: this.userName(s.submitted_by),
        submittedAt: s.submitted_at,
        note: s.note,
        isLate: Boolean(s.is_late),
        criteriaSnapshot: parseJson<string[]>(s.criteria_snapshot, []),
        status: s.status,
        modelVersion: s.model_version,
        aiResult: parseJson<Record<string, unknown> | null>(s.ai_result, null),
        reviewResult: parseJson<Record<string, unknown> | null>(s.review_result, null),
        aiAttempts: s.ai_attempts,
        decidedAt: s.decided_at,
        decidedBy: s.decided_by,
        decidedByName: s.decided_by === 'ai' ? 'AI 验收' : this.userName(s.decided_by),
        isLatest: Boolean(s.is_latest),
        evidence: evidence.map((e) => ({
          id: e.id,
          kind: e.kind,
          originalFilename: e.original_filename,
          mimeType: e.mime_type,
          sizeBytes: e.size_bytes,
          extractable: Boolean(e.extractable),
          extractError: e.extract_error,
          textPreview: (e.text_content || '').slice(0, 400),
          textContent: (e.text_content || '').slice(0, 20000),
          createdAt: e.created_at,
        })),
      };
    });

    const timeline: TimelineView[] = events.map((e) => ({
      id: e.id,
      type: e.type,
      actorId: e.actor_id,
      actorName: e.actor_id ? this.userName(e.actor_id) : '系统',
      payload: parseJson<Record<string, unknown>>(e.payload, {}),
      reason: e.reason,
      createdAt: e.created_at,
    }));

    const canOwnerAct = item.owner_id === user.id && item.status === 'in_progress';
    const canReview = item.status === 'pending_review' && reviewerId === user.id;
    return {
      accessLevel: 'full',
      item: {
        ...this.itemBasic(item),
        originExcerpt: parseJson<Record<string, unknown>[]>(item.origin_excerpt, []),
        lastNudgeAt: null,
        latestSubmission: latestSub
          ? {
              id: latestSub.id,
              version: latestSub.version,
              status: latestSub.status,
              submittedAt: latestSub.submitted_at,
              isLate: Boolean(latestSub.is_late),
            }
          : null,
      },
      permissions: {
        canOrganize: isOrganizer,
        canUpdateProgress: canOwnerAct,
        canRequestHelp: canOwnerAct,
        canRequestExtension: canOwnerAct,
        canSubmit: canOwnerAct,
        canReview,
        canAssignReviewer: isOrganizer,
        canEditSummary: isOrganizer,
        canSuggestSummary: isOrganizer,
        canReassign: isOrganizer && !['done', 'revoked'].includes(item.status),
        canRevoke: isOrganizer && !['done', 'revoked'].includes(item.status),
        canReopen: isOrganizer && item.status === 'done',
      },
      sourceMeeting: meeting ? { id: meeting.id, title: meeting.title } : null,
      timeline,
      submissions: submissionViews,
      extensionRequests: extensions.map((x) => ({
        id: x.id,
        requestedById: x.requested_by,
        requestedByName: this.userName(x.requested_by),
        newDueDate: x.new_due_date,
        reason: x.reason,
        status: x.status,
        decidedById: x.decided_by,
        decidedByName: this.userName(x.decided_by),
        decidedAt: x.decided_at,
        decisionNote: x.decision_note,
        createdAt: x.created_at,
      })),
      feedback: feedback.map((f) => ({
        id: f.id,
        meetingId: f.meeting_id,
        authorId: f.author_id,
        authorName: this.userName(f.author_id),
        content: f.content,
        suggestedSummary: f.suggested_summary,
        status: f.status,
        reviewedById: f.reviewed_by,
        reviewedByName: this.userName(f.reviewed_by),
        reviewedAt: f.reviewed_at,
        reviewNote: f.review_note,
        createdAt: f.created_at,
      })),
      publicSummaries: summaries.map((s) => ({
        id: s.id,
        version: s.version,
        summary: s.summary,
        progressConfirmedAt: s.progress_confirmed_at,
        approvedById: s.approved_by,
        approvedByName: this.userName(s.approved_by),
        createdAt: s.created_at,
      })),
      references: refs.map((r) => ({
        meetingId: r.meeting_id,
        meetingTitle: r.title,
        summary: r.summary_snapshot,
        progressConfirmedAt: r.progress_confirmed_at,
      })),
      ...(level === 'full' ? {} : {}),
    };
  }

  // ---------------- owner actions ----------------

  requireOwner(user: SessionUser, itemId: string): ItemRow {
    const item = getItemRow(this.core, itemId);
    if (item.owner_id !== user.id) throw forbidden('仅该事项负责人可执行该操作');
    return item;
  }

  addProgress(user: SessionUser, itemId: string, input: { note: string }): Record<string, unknown> {
    const item = this.requireOwner(user, itemId);
    if (item.status !== 'in_progress') throw conflict('只有执行中的事项可以更新进展', 'invalid_state');
    const note = String(input.note ?? '').trim();
    if (!note) throw badRequest('请填写进展说明');
    if (note.length > 2000) throw badRequest('进展说明过长');
    const now = nowIso(this.core.now());
    this.core.db.tx(() => {
      this.bumpVersion(itemId, now);
      this.addEvent(itemId, user.id, 'progress', { note }, null, now);
    });
    this.core.audit(user.id, 'item.progress', 'item', itemId, {});
    return { ok: true, itemId, version: getItemRow(this.core, itemId).version };
  }

  setBlocked(user: SessionUser, itemId: string, input: { blocked: boolean; note?: string }): Record<string, unknown> {
    const item = this.requireOwner(user, itemId);
    if (!['in_progress', 'pending_acceptance', 'pending_review'].includes(item.status)) throw conflict('当前状态不能标记受阻', 'invalid_state');
    const note = String(input.note ?? '').trim().slice(0, 500);
    if (input.blocked && !note) throw badRequest('请填写受阻原因');
    const now = nowIso(this.core.now());
    this.core.db.tx(() => {
      this.core.db.run('UPDATE items SET blocked = ?, blocked_note = ?, updated_at = ? WHERE id = ?', input.blocked ? 1 : 0, input.blocked ? note : null, now, itemId);
      this.bumpVersion(itemId, now);
      this.addEvent(itemId, user.id, input.blocked ? 'blocked' : 'unblocked', { note: input.blocked ? note : item.blocked_note }, input.blocked ? note : null, now);
    });
    return { ok: true, itemId, version: getItemRow(this.core, itemId).version };
  }

  requestHelp(user: SessionUser, itemId: string, input: { message: string }): Record<string, unknown> {
    const item = this.requireOwner(user, itemId);
    if (item.status !== 'in_progress') throw conflict('只有执行中的事项可以请求协助', 'invalid_state');
    const message = String(input.message ?? '').trim();
    if (!message) throw badRequest('请填写需要协助的内容');
    const now = nowIso(this.core.now());
    let version = item.version;
    this.core.db.tx(() => {
      this.bumpVersion(itemId, now);
      const updated = getItemRow(this.core, itemId);
      version = updated.version;
      this.addEvent(itemId, user.id, 'help', { message }, null, now);
      const rules = this.core.settings.getReminders();
      if (rules.helpNotifyOrganizer && updated.organizer_id !== user.id) {
        this.core.notifications.enqueue({
          eventType: 'help_request',
          itemId,
          meetingId: item.source_meeting_id,
          recipientUserId: updated.organizer_id,
          recipientRole: 'organizer',
          version,
          title: `${this.userName(user.id)} 请求协助：${updated.title}`,
          body: `负责人 ${this.userName(user.id)} 就事项「${updated.title}」请求协助：${message}`,
          link: `/items/${itemId}`,
        });
      }
    });
    this.fireDispatch();
    this.core.audit(user.id, 'item.help', 'item', itemId, {});
    return { ok: true, itemId, version };
  }

  requestExtension(user: SessionUser, itemId: string, input: { newDueDate: string; reason: string }): Record<string, unknown> {
    const item = this.requireOwner(user, itemId);
    if (item.status !== 'in_progress') throw conflict('只有执行中的事项可以申请延期', 'invalid_state');
    if (!isValidDateStr(input.newDueDate)) throw badRequest('新截止日期格式应为 YYYY-MM-DD');
    if (input.newDueDate <= item.due_date) throw badRequest('延期后的截止日期必须晚于当前截止日期');
    const reason = String(input.reason ?? '').trim();
    if (!reason) throw badRequest('请填写延期理由');
    const pending = this.core.db.get('SELECT id FROM due_extension_requests WHERE item_id = ? AND status = ?', itemId, 'pending');
    if (pending) throw conflict('已有待审批的延期申请', 'pending_exists');
    const id = newId('ext');
    const now = nowIso(this.core.now());
    let version = item.version;
    this.core.db.tx(() => {
      this.core.db.run(
        "INSERT INTO due_extension_requests(id, item_id, requested_by, new_due_date, reason, status, created_at) VALUES(?, ?, ?, ?, ?, 'pending', ?)",
        id,
        itemId,
        user.id,
        input.newDueDate,
        reason.slice(0, 500),
        now,
      );
      this.bumpVersion(itemId, now);
      version = getItemRow(this.core, itemId).version;
      this.addEvent(itemId, user.id, 'extension_requested', { requestId: id, newDueDate: input.newDueDate, reason, currentDueDate: item.due_date }, reason, now);
      if (item.organizer_id !== user.id) {
        this.core.notifications.enqueue({
          eventType: 'extension_requested',
          itemId,
          meetingId: item.source_meeting_id,
          recipientUserId: item.organizer_id,
          recipientRole: 'organizer',
          version,
          title: `延期申请待审批：${item.title}`,
          body: `${this.userName(user.id)} 申请将截止日期从 ${item.due_date} 延期至 ${input.newDueDate}，理由：${reason}`,
          link: `/items/${itemId}`,
        });
      }
    });
    this.fireDispatch();
    return { id, status: 'pending', newDueDate: input.newDueDate, version };
  }

  decideExtension(user: SessionUser, requestId: string, input: { approve: boolean; note?: string }): Record<string, unknown> {
    const req = this.core.db.get<ExtensionRow>('SELECT * FROM due_extension_requests WHERE id = ?', requestId);
    if (!req) throw notFound('延期申请不存在');
    const item = getItemRow(this.core, req.item_id);
    if (item.organizer_id !== user.id) throw forbidden('仅事项组织者可审批延期');
    if (req.status !== 'pending') throw conflict('该延期申请已处理', 'already_decided');
    if (item.status !== 'in_progress') throw conflict('事项已不处于执行中，无法审批延期', 'invalid_state');
    const note = String(input.note ?? '').trim().slice(0, 500);
    const now = nowIso(this.core.now());
    let version = item.version;
    this.core.db.tx(() => {
      const curItem = getItemRow(this.core, req.item_id);
      const oldDue = curItem.due_date;
      if (input.approve) {
        this.core.db.run(
          'UPDATE due_extension_requests SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?',
          'approved',
          user.id,
          now,
          note || null,
          requestId,
        );
        this.core.db.run('UPDATE items SET due_date = ?, updated_at = ? WHERE id = ?', req.new_due_date, now, item.id);
        // Old due-date nudges must not be sent after the extension is approved.
        this.core.notifications.cancelPendingReminders(item.id);
        this.bumpVersion(item.id, now);
        version = getItemRow(this.core, item.id).version;
        this.addEvent(item.id, user.id, 'extension_approved', { requestId, oldDue, newDue: req.new_due_date, reason: req.reason, note }, req.reason, now);
        this.core.notifications.enqueue({
          eventType: 'extension_result',
          itemId: item.id,
          meetingId: item.source_meeting_id,
          recipientUserId: item.owner_id,
          recipientRole: 'owner',
          version,
          title: input.approve ? `延期申请已批准：${item.title}` : '',
          body: `截止日期已调整为 ${req.new_due_date}（原截止日期 ${oldDue}，原期限已保留在记录中）。${note ? `审批说明：${note}` : ''}`,
          link: `/items/${item.id}`,
        });
      } else {
        this.core.db.run(
          'UPDATE due_extension_requests SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?',
          'rejected',
          user.id,
          now,
          note || null,
          requestId,
        );
        this.bumpVersion(item.id, now);
        version = getItemRow(this.core, item.id).version;
        this.addEvent(item.id, user.id, 'extension_rejected', { requestId, currentDue: oldDue, requestedDue: req.new_due_date, reason: req.reason, note }, note || req.reason, now);
        this.core.notifications.enqueue({
          eventType: 'extension_result',
          itemId: item.id,
          meetingId: item.source_meeting_id,
          recipientUserId: item.owner_id,
          recipientRole: 'owner',
          version,
          title: `延期申请未通过：${item.title}`,
          body: `原截止日期 ${oldDue} 保持不变。${note ? `审批说明：${note}` : ''}`,
          link: `/items/${item.id}`,
        });
      }
    });
    this.fireDispatch();
    this.core.audit(user.id, 'item.extension_decide', 'item', item.id, { requestId, approve: input.approve });
    return { ok: true, requestId, status: input.approve ? 'approved' : 'rejected', version };
  }

  // ---------------- submissions ----------------

  async submitResult(
    user: SessionUser,
    itemId: string,
    input: { note?: string; files?: UploadedFile[] },
  ): Promise<Record<string, unknown>> {
    const item = this.requireOwner(user, itemId);
    if (item.status !== 'in_progress') throw conflict('只有执行中的事项可以提交结果', 'invalid_state');
    const note = String(input.note ?? '').trim().slice(0, 4000);
    const files = (input.files ?? []).filter((f) => f.data && f.filename);
    if (!note && files.length === 0) throw badRequest('请填写提交说明或上传结果附件');
    if (files.length > 10) throw badRequest('单次最多上传 10 个附件');
    let total = 0;
    for (const f of files) {
      if (!isSupportedEvidenceText(f.filename)) {
        throw badRequest(`不支持的结果附件类型：${f.filename}（支持 TXT、DOCX 和可提取文本的 PDF）`, 'invalid_file');
      }
      if (f.data.length > this.core.config.maxEvidenceBytes) throw badRequest(`附件超过大小限制：${f.filename}`);
      total += f.data.length;
    }
    if (total > this.core.config.maxEvidenceBytes * 2) throw badRequest('附件总大小超过限制');
    const submissionId = newId('sub');
    const now = nowIso(this.core.now());
    const tz = this.core.settings.getOrg().timezone;
    const localToday = dateInTz(now, tz);
    const isLate = localToday > item.due_date ? 1 : 0;

    const evidencePrepared: { id: string; kind: string; textContent: string; originalFilename: string | null; storedPath: string | null; mimeType: string | null; sizeBytes: number | null; extractable: number; extractError: string | null }[] = [];
    for (const f of files) {
      const evId = newId('evd');
      const storedPath = this.core.materials.storeFile(`evidence/${submissionId}`, f.filename, f.data);
      let extractable = 1;
      let extractError: string | null = null;
      let textContent = '';
      try {
        const res = await extractTextFile(f.filename, f.data);
        textContent = res.text.slice(0, 60000);
      } catch (e) {
        extractable = 0;
        if (e instanceof BadFileError) extractError = e.message;
        else extractError = e instanceof Error ? e.message : '附件解析失败';
      }
      evidencePrepared.push({
        id: evId,
        kind: 'file',
        textContent,
        originalFilename: f.filename,
        storedPath,
        mimeType: f.mimeType || mimeFor(f.filename),
        sizeBytes: f.data.length,
        extractable,
        extractError,
      });
    }

    const result = this.core.db.tx(() => {
      const cur = getItemRow(this.core, itemId);
      if (cur.owner_id !== user.id) throw forbidden('仅该事项负责人可提交结果');
      if (cur.status !== 'in_progress') throw conflict('事项状态已变化，无法重复提交', 'invalid_state');
      const maxVer = this.core.db.get<{ m: number }>('SELECT COALESCE(MAX(version), 0) AS m FROM submissions WHERE item_id = ?', itemId)?.m ?? 0;
      const version = maxVer + 1;
      this.core.db.run("UPDATE submissions SET is_latest = 0, status = CASE WHEN status IN ('pending_acceptance','pending_review') THEN 'superseded' ELSE status END, updated_at = ? WHERE item_id = ? AND is_latest = 1", now, itemId);
      this.core.db.run(
        `INSERT INTO submissions(id, item_id, version, submitted_by, submitted_at, note, is_late, criteria_snapshot, status, ai_attempts, is_latest, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'pending_acceptance', 0, 1, ?, ?)`,
        submissionId,
        itemId,
        version,
        user.id,
        now,
        note,
        isLate,
        cur.acceptance_criteria,
        now,
        now,
      );
      if (note) {
        this.core.db.run(
          "INSERT INTO submission_evidence(id, submission_id, kind, text_content, extractable, created_at) VALUES(?, ?, 'text', ?, 1, ?)",
          newId('evd'),
          submissionId,
          note,
          now,
        );
      }
      for (const e of evidencePrepared) {
        this.core.db.run(
          'INSERT INTO submission_evidence(id, submission_id, kind, text_content, original_filename, stored_path, mime_type, size_bytes, extractable, extract_error, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          e.id,
          submissionId,
          e.kind,
          e.textContent,
          e.originalFilename,
          e.storedPath,
          e.mimeType,
          e.sizeBytes,
          e.extractable,
          e.extractError,
          now,
        );
      }
      this.core.db.run("UPDATE items SET status = 'pending_acceptance', latest_submission_id = ?, updated_at = ? WHERE id = ?", submissionId, now, itemId);
      this.bumpVersion(itemId, now);
      const newItem = getItemRow(this.core, itemId);
      this.addEvent(
        itemId,
        user.id,
        'submitted',
        { submissionId, version, isLate: Boolean(isLate), note, evidenceCount: evidencePrepared.length },
        null,
        now,
      );
      this.core.notifications.cancelPendingReminders(itemId);
      this.core.jobs.enqueue(
        'acceptance',
        { submissionId, itemId, version },
        { dedupeKey: `accept:${submissionId}`, maxAttempts: this.core.config.acceptanceMaxAttempts },
      );
      return { submissionId, version, itemVersion: newItem.version };
    });
    this.core.audit(user.id, 'item.submit', 'item', itemId, { submissionId, version: result.version });
    return { ok: true, itemId, submissionId: result.submissionId, version: result.version };
  }

  reviewSubmission(user: SessionUser, itemId: string, input: { decision: 'close' | 'return'; note?: string; submissionId?: string }): Record<string, unknown> {
    const item = getItemRow(this.core, itemId);
    const reviewerId = effectiveReviewerId(item);
    if (reviewerId !== user.id) throw forbidden('仅指定复核人或会议组织者可复核该事项');
    if (item.status !== 'pending_review') throw conflict('事项当前不在待复核状态', 'invalid_state');
    if (!item.latest_submission_id) throw conflict('没有待复核的提交', 'invalid_state');
    const latest = this.core.db.get<SubmissionRow>('SELECT * FROM submissions WHERE id = ?', item.latest_submission_id);
    if (!latest) throw notFound('提交记录不存在');
    if (input.submissionId && input.submissionId !== latest.id) throw conflict('只能复核最新版本的提交，旧版本不可覆盖新提交', 'stale_submission');
    if (latest.status !== 'pending_review') throw conflict('该提交不在待复核状态', 'invalid_state');
    const decision = input.decision;
    if (decision !== 'close' && decision !== 'return') throw badRequest('复核决定无效');
    const note = String(input.note ?? '').trim().slice(0, 1000);
    if (decision === 'return' && !note) throw badRequest('退回补充时请填写需要补充的内容');
    const now = nowIso(this.core.now());
    let version = item.version;
    this.core.db.tx(() => {
      const curItem = getItemRow(this.core, itemId);
      if (curItem.status !== 'pending_review' || curItem.latest_submission_id !== latest.id) throw conflict('事项状态已变化，请刷新后重试', 'stale_state');
      const reviewResult = {
        decision,
        note,
        reviewerId: user.id,
        reviewerName: this.userName(user.id),
        at: now,
        submissionId: latest.id,
        submissionVersion: latest.version,
      };
      if (decision === 'close') {
        this.core.db.run(
          "UPDATE submissions SET status = 'accepted', review_result = ?, decided_at = ?, decided_by = ?, updated_at = ? WHERE id = ?",
          JSON.stringify(reviewResult),
          now,
          user.id,
          now,
          latest.id,
        );
        this.core.db.run(
          "UPDATE items SET status = 'done', closed_at = ?, close_reason = 'review_closed', updated_at = ? WHERE id = ?",
          now,
          now,
          itemId,
        );
        this.bumpVersion(itemId, now);
        version = getItemRow(this.core, itemId).version;
        this.addEvent(itemId, user.id, 'review_closed', { submissionId: latest.id, version: latest.version, note }, note || null, now);
        this.core.notifications.cancelPendingReminders(itemId);
        this.core.notifications.enqueue({
          eventType: 'item_done',
          itemId,
          meetingId: curItem.source_meeting_id,
          recipientUserId: curItem.owner_id,
          recipientRole: 'owner',
          version: curItem.cycle * 10000 + latest.version,
          title: `事项已办结：${curItem.title}`,
          body: `复核人已确认验收通过，事项已办结。${note ? `复核说明：${note}` : ''}`,
          link: `/items/${itemId}`,
        });
      } else {
        this.core.db.run(
          "UPDATE submissions SET status = 'returned', review_result = ?, decided_at = ?, decided_by = ?, updated_at = ? WHERE id = ?",
          JSON.stringify(reviewResult),
          now,
          user.id,
          now,
          latest.id,
        );
        this.core.db.run("UPDATE items SET status = 'in_progress', updated_at = ? WHERE id = ?", now, itemId);
        this.bumpVersion(itemId, now);
        version = getItemRow(this.core, itemId).version;
        this.addEvent(itemId, user.id, 'review_returned', { submissionId: latest.id, version: latest.version, note }, note, now);
        this.core.notifications.enqueue({
          eventType: 'review_returned',
          itemId,
          meetingId: curItem.source_meeting_id,
          recipientUserId: curItem.owner_id,
          recipientRole: 'owner',
          version: curItem.cycle * 10000 + latest.version,
          title: `需要补充材料：${curItem.title}`,
          body: `复核人退回了第 ${latest.version} 版提交，原因：${note}。请补充或修正后重新提交。`,
          link: `/items/${itemId}`,
        });
      }
    });
    this.fireDispatch();
    this.core.audit(user.id, 'item.review', 'item', itemId, { decision, submissionId: latest.id });
    return { ok: true, itemId, decision, version };
  }

  // ---------------- organizer actions ----------------

  reassign(user: SessionUser, itemId: string, input: { newOwnerId: string; reason: string }): Record<string, unknown> {
    const item = getItemRow(this.core, itemId);
    if (item.organizer_id !== user.id) throw forbidden('仅事项组织者可改派');
    if (['done', 'revoked'].includes(item.status)) throw conflict('已办结或已撤销的事项不能改派', 'invalid_state');
    if (!input.newOwnerId) throw badRequest('请选择新的负责人');
    if (input.newOwnerId === item.owner_id) throw badRequest('新负责人与当前负责人相同');
    const newOwner = this.core.db.get<{ id: string; display_name: string; active: number }>('SELECT id, display_name, active FROM users WHERE id = ?', input.newOwnerId);
    if (!newOwner || !newOwner.active) throw badRequest('新负责人不存在或已停用');
    const reason = String(input.reason ?? '').trim();
    if (!reason) throw badRequest('请填写改派理由');
    const oldOwnerId = item.owner_id;
    const oldName = this.userName(oldOwnerId);
    const now = nowIso(this.core.now());
    let version = item.version;
    this.core.db.tx(() => {
      const cur = getItemRow(this.core, itemId);
      if (['done', 'revoked'].includes(cur.status)) throw conflict('事项状态已变化，无法改派', 'invalid_state');
      this.core.db.run('UPDATE items SET owner_id = ?, updated_at = ? WHERE id = ?', newOwner.id, now, itemId);
      this.bumpVersion(itemId, now);
      version = getItemRow(this.core, itemId).version;
      this.addEvent(itemId, user.id, 'reassigned', { fromOwnerId: oldOwnerId, fromOwnerName: oldName, toOwnerId: newOwner.id, toOwnerName: newOwner.display_name, reason }, reason, now);
      this.core.notifications.cancelPendingForOwner(itemId, oldOwnerId, true);
      const criteria = parseJson<string[]>(cur.acceptance_criteria, []);
      this.core.notifications.enqueue({
        eventType: 'reassigned',
        itemId,
        meetingId: cur.source_meeting_id,
        recipientUserId: newOwner.id,
        recipientRole: 'owner',
        version,
        title: `事项已转交给你：${cur.title}`,
        body: `负责人由 ${oldName} 变更为你，截止日期 ${cur.due_date}。验收标准：${criteria.join('；')}。${reason ? `改派说明：${reason}` : ''}`,
        link: `/items/${itemId}`,
      });
    });
    this.fireDispatch();
    this.core.audit(user.id, 'item.reassign', 'item', itemId, { oldOwnerId, newOwnerId: newOwner.id });
    return { ok: true, itemId, version };
  }

  revoke(user: SessionUser, itemId: string, input: { reason: string }): Record<string, unknown> {
    const item = getItemRow(this.core, itemId);
    if (item.organizer_id !== user.id) throw forbidden('仅事项组织者可撤销事项');
    if (['done', 'revoked'].includes(item.status)) throw conflict('事项已办结或已撤销，无法再次撤销', 'invalid_state');
    const reason = String(input.reason ?? '').trim();
    if (!reason) throw badRequest('撤销事项必须填写原因');
    const now = nowIso(this.core.now());
    let version = item.version;
    this.core.db.tx(() => {
      const cur = getItemRow(this.core, itemId);
      if (['done', 'revoked'].includes(cur.status)) throw conflict('事项状态已变化，无法撤销', 'invalid_state');
      this.core.db.run("UPDATE items SET status = 'revoked', closed_at = ?, close_reason = 'revoked', updated_at = ? WHERE id = ?", now, now, itemId);
      this.core.db.run("UPDATE submissions SET status = 'cancelled', updated_at = ? WHERE item_id = ? AND status = 'pending_acceptance' AND is_latest = 1", now, itemId);
      this.bumpVersion(itemId, now);
      version = getItemRow(this.core, itemId).version;
      this.addEvent(itemId, user.id, 'revoked', { previousStatus: cur.status, reason }, reason, now);
      this.core.notifications.cancelPendingReminders(itemId);
      this.core.notifications.enqueue({
        eventType: 'item_revoked',
        itemId,
        meetingId: cur.source_meeting_id,
        recipientUserId: cur.owner_id,
        recipientRole: 'owner',
        version,
        title: `事项已撤销：${cur.title}`,
        body: `组织者撤销了该事项。原因：${reason}`,
        link: `/items/${itemId}`,
      });
    });
    this.fireDispatch();
    this.core.audit(user.id, 'item.revoke', 'item', itemId, { reason });
    return { ok: true, itemId, version };
  }

  reopen(user: SessionUser, itemId: string, input: { reason: string }): Record<string, unknown> {
    const item = getItemRow(this.core, itemId);
    if (item.organizer_id !== user.id) throw forbidden('仅事项组织者可重新打开事项');
    if (item.status !== 'done') throw conflict('只有已办结的事项可以重新打开', 'invalid_state');
    const reason = String(input.reason ?? '').trim();
    if (!reason) throw badRequest('重新打开误办结事项必须填写原因');
    const now = nowIso(this.core.now());
    let version = item.version;
    this.core.db.tx(() => {
      const cur = getItemRow(this.core, itemId);
      if (cur.status !== 'done') throw conflict('事项状态已变化', 'invalid_state');
      this.core.db.run(
        "UPDATE items SET status = 'in_progress', closed_at = NULL, close_reason = NULL, reopen_count = reopen_count + 1, cycle = cycle + 1, blocked = 0, blocked_note = NULL, updated_at = ? WHERE id = ?",
        now,
        itemId,
      );
      this.bumpVersion(itemId, now);
      version = getItemRow(this.core, itemId).version;
      this.addEvent(itemId, user.id, 'reopened', { reason, previousCloseReason: cur.close_reason, previousSubmissionId: cur.latest_submission_id }, reason, now);
      this.core.notifications.enqueue({
        eventType: 'item_reopened',
        itemId,
        meetingId: cur.source_meeting_id,
        recipientUserId: cur.owner_id,
        recipientRole: 'owner',
        version: `cycle${cur.cycle + 1}`,
        title: `事项已重新打开：${cur.title}`,
        body: `组织者重新打开了该事项。原因：${reason}。请继续跟进并按标准提交结果。`,
        link: `/items/${itemId}`,
      });
    });
    this.fireDispatch();
    this.core.audit(user.id, 'item.reopen', 'item', itemId, { reason });
    return { ok: true, itemId, version };
  }

  setReviewer(user: SessionUser, itemId: string, input: { reviewerId: string | null }): Record<string, unknown> {
    const item = getItemRow(this.core, itemId);
    if (item.organizer_id !== user.id) throw forbidden('仅事项组织者可指定复核人');
    let reviewerId = item.organizer_id;
    if (input.reviewerId) {
      const r = this.core.db.get<{ id: string; active: number }>('SELECT id, active FROM users WHERE id = ?', input.reviewerId);
      if (!r || !r.active) throw badRequest('复核人不存在或已停用');
      reviewerId = r.id;
    }
    const now = nowIso(this.core.now());
    const oldReviewer = effectiveReviewerId(item);
    this.core.db.tx(() => {
      this.core.db.run('UPDATE items SET reviewer_id = ?, updated_at = ? WHERE id = ?', reviewerId, now, itemId);
      this.bumpVersion(itemId, now);
      this.addEvent(itemId, user.id, 'reviewer_changed', { fromReviewerId: oldReviewer, toReviewerId: reviewerId }, null, now);
      if (reviewerId !== user.id && item.status === 'pending_review') {
        this.core.notifications.enqueue({
          eventType: 'review_required',
          itemId,
          meetingId: item.source_meeting_id,
          recipientUserId: reviewerId,
          recipientRole: 'reviewer',
          version: `assign:${getItemRow(this.core, itemId).version}`,
          title: `待复核：${item.title}`,
          body: `你被指定为事项「${item.title}」的复核人，请查看提交证据并决定办结或退回补充。`,
          link: `/items/${itemId}`,
        });
      }
    });
    this.fireDispatch();
    this.core.audit(user.id, 'item.set_reviewer', 'item', itemId, { reviewerId });
    return { ok: true, itemId, reviewerId };
  }

  // ---------------- public summary & feedback ----------------

  async suggestSummary(user: SessionUser, itemId: string): Promise<{ summary: string }> {
    const item = getItemRow(this.core, itemId);
    if (item.organizer_id !== user.id) throw forbidden('仅事项组织者可生成公开摘要');
    const active = createActiveTextProvider(this.core);
    const events = this.core.db.all<ItemEventRow>("SELECT * FROM item_events WHERE item_id = ? AND type NOT IN ('public_summary_updated','feedback_approved') ORDER BY created_at DESC LIMIT 15", itemId);
    const mapped = events.reverse().map((e) => {
      const p = parseJson<Record<string, unknown>>(e.payload, {});
      let text = e.type;
      if (e.type === 'progress') text = `更新进展：${String(p.note ?? '')}`;
      else if (e.type === 'help') text = `请求协助：${String(p.message ?? '')}`;
      else if (e.type === 'submitted') text = `提交第 ${String(p.version ?? '')} 版结果`;
      else if (e.type === 'review_returned') text = `复核退回：${String(p.note ?? '')}`;
      else if (e.type === 'auto_closed' || e.type === 'review_closed') text = '已验收办结';
      else if (e.type === 'extension_approved') text = `延期批准至 ${String(p.newDue ?? '')}`;
      else if (e.type === 'reassigned') text = `改派给 ${String(p.toOwnerName ?? '')}`;
      else if (e.type === 'reopened') text = `重新打开：${String(p.reason ?? '')}`;
      else if (e.type === 'blocked') text = `受阻：${String(p.note ?? '')}`;
      return { type: e.type, text, at: e.created_at };
    });
    const input: SummarizeInput = {
      itemTitle: item.title,
      requirement: item.requirement,
      status: item.status,
      dueDate: item.due_date,
      events: mapped,
      previousSummary: item.public_summary,
    };
    try {
      const summary = await active.provider.summarize(input);
      return { summary };
    } catch (e) {
      if (e instanceof ProviderError) throw new AppError(502, `生成摘要失败：${e.message}`, 'provider_error');
      throw e;
    }
  }

  updatePublicSummary(user: SessionUser, itemId: string, input: { summary: string; progressConfirmedAt?: string }): Record<string, unknown> {
    const item = getItemRow(this.core, itemId);
    if (item.organizer_id !== user.id) throw forbidden('仅事项组织者可更新公开摘要');
    const summary = String(input.summary ?? '').trim().slice(0, 2000);
    if (!summary) throw badRequest('公开摘要不能为空');
    const now = nowIso(this.core.now());
    const result = this.core.db.tx(() => {
      const maxVer = this.core.db.get<{ m: number }>('SELECT COALESCE(MAX(version), 0) AS m FROM item_public_summaries WHERE item_id = ?', itemId)?.m ?? 0;
      const version = maxVer + 1;
      this.core.db.run(
        'INSERT INTO item_public_summaries(id, item_id, version, summary, progress_confirmed_at, approved_by, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
        newId('ps'),
        itemId,
        version,
        summary,
        now,
        user.id,
        now,
      );
      this.core.db.run(
        'UPDATE items SET public_summary = ?, public_summary_updated_at = ?, progress_confirmed_at = ?, updated_at = ? WHERE id = ?',
        summary,
        now,
        now,
        now,
        itemId,
      );
      this.bumpVersion(itemId, now);
      this.addEvent(itemId, user.id, 'public_summary_updated', { version, summary }, null, now);
      return { version, progressConfirmedAt: now };
    });
    this.core.audit(user.id, 'item.update_summary', 'item', itemId, { version: result.version });
    return { ok: true, itemId, summary, ...result };
  }

  submitFeedback(user: SessionUser, itemId: string, input: { content: string; meetingId?: string; suggestedSummary?: string }): Record<string, unknown> {
    const item = getItemRow(this.core, itemId);
    if (!canViewItemPublic(this.core, user.id, item)) throw forbidden('没有权限对该事项提交反馈');
    const content = String(input.content ?? '').trim().slice(0, 2000);
    if (!content) throw badRequest('请填写反馈内容');
    let meetingId: string | null = input.meetingId ?? null;
    if (meetingId) {
      if (!canAccessMeeting(this.core, meetingId, user.id)) throw forbidden('没有权限在该会议下反馈');
      const isSource = item.source_meeting_id === meetingId;
      const isRef = Boolean(this.core.db.get('SELECT 1 AS x FROM meeting_item_refs WHERE meeting_id = ? AND item_id = ?', meetingId, itemId));
      if (!isSource && !isRef) throw badRequest('该会议未引用此事项');
    } else {
      // 优先归属最近一次确认进度的引用会议；同一进度确认被多个会议沿用快照时，归属最早引用它的会议
      const ref = this.core.db.get<{ meeting_id: string }>(
        `SELECT r.meeting_id FROM meeting_item_refs r JOIN meetings m ON m.id = r.meeting_id LEFT JOIN meeting_participants p ON p.meeting_id = m.id AND p.user_id = ? WHERE r.item_id = ? AND (m.organizer_id = ? OR p.user_id IS NOT NULL) ORDER BY COALESCE(r.progress_confirmed_at, r.created_at) DESC, r.rowid ASC LIMIT 1`,
        user.id,
        itemId,
        user.id,
      );
      meetingId = ref?.meeting_id ?? item.source_meeting_id;
    }
    const suggestedSummary = String(input.suggestedSummary ?? '').trim().slice(0, 1000);
    const id = newId('fb');
    const now = nowIso(this.core.now());
    let version = item.version;
    this.core.db.tx(() => {
      this.core.db.run(
        "INSERT INTO item_feedback(id, item_id, meeting_id, author_id, content, suggested_summary, status, created_at) VALUES(?, ?, ?, ?, ?, ?, 'pending', ?)",
        id,
        itemId,
        meetingId,
        user.id,
        content,
        suggestedSummary,
        now,
      );
      this.bumpVersion(itemId, now);
      version = getItemRow(this.core, itemId).version;
      this.addEvent(itemId, user.id, 'feedback_submitted', { feedbackId: id, meetingId, content }, null, now);
      if (item.organizer_id !== user.id) {
        this.core.notifications.enqueue({
          eventType: 'feedback_pending',
          itemId,
          meetingId: item.source_meeting_id,
          recipientUserId: item.organizer_id,
          recipientRole: 'organizer',
          version,
          title: `待审核反馈：${item.title}`,
          body: `${this.userName(user.id)} 提交了反馈：${content.slice(0, 160)}`,
          link: `/items/${itemId}`,
        });
      }
    });
    this.fireDispatch();
    return { id, status: 'pending', content, suggestedSummary, meetingId };
  }

  reviewFeedback(user: SessionUser, feedbackId: string, input: { decision: 'approve' | 'reject'; summary?: string; note?: string }): Record<string, unknown> {
    const fb = this.core.db.get<FeedbackRow>('SELECT * FROM item_feedback WHERE id = ?', feedbackId);
    if (!fb) throw notFound('反馈不存在');
    const item = getItemRow(this.core, fb.item_id);
    if (item.organizer_id !== user.id) throw forbidden('仅事项组织者可审核反馈');
    if (fb.status !== 'pending') throw conflict('该反馈已审核', 'already_reviewed');
    if (input.decision !== 'approve' && input.decision !== 'reject') throw badRequest('审核决定无效');
    const note = String(input.note ?? '').trim().slice(0, 500);
    const now = nowIso(this.core.now());
    const result = this.core.db.tx(() => {
      if (input.decision === 'approve') {
        const summary = (typeof input.summary === 'string' && input.summary.trim()) || fb.suggested_summary.trim() || fb.content;
        const maxVer = this.core.db.get<{ m: number }>('SELECT COALESCE(MAX(version), 0) AS m FROM item_public_summaries WHERE item_id = ?', item.id)?.m ?? 0;
        const version = maxVer + 1;
        this.core.db.run(
          'INSERT INTO item_public_summaries(id, item_id, version, summary, progress_confirmed_at, approved_by, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
          newId('ps'),
          item.id,
          version,
          summary.slice(0, 2000),
          now,
          user.id,
          now,
        );
        this.core.db.run(
          'UPDATE items SET public_summary = ?, public_summary_updated_at = ?, progress_confirmed_at = ?, updated_at = ? WHERE id = ?',
          summary.slice(0, 2000),
          now,
          now,
          now,
          item.id,
        );
        this.core.db.run("UPDATE item_feedback SET status = 'approved', reviewed_by = ?, reviewed_at = ?, review_note = ? WHERE id = ?", user.id, now, note || null, fb.id);
        this.bumpVersion(item.id, now);
        this.addEvent(item.id, user.id, 'feedback_approved', { feedbackId: fb.id, summary: summary.slice(0, 2000), version }, null, now);
        if (fb.author_id !== user.id) {
          this.core.notifications.enqueue({
            eventType: 'feedback_approved',
            itemId: item.id,
            meetingId: item.source_meeting_id,
            recipientUserId: fb.author_id,
            recipientRole: 'reviewer',
            version: `fb${version}`,
            title: `反馈已被采纳：${item.title}`,
            body: `组织者已确认你的反馈并更新公开摘要：${summary.slice(0, 200)}`,
            link: `/items/${item.id}`,
          });
        }
        return { status: 'approved', summaryVersion: version, summary: summary.slice(0, 2000) };
      }
      this.core.db.run("UPDATE item_feedback SET status = 'rejected', reviewed_by = ?, reviewed_at = ?, review_note = ? WHERE id = ?", user.id, now, note || null, fb.id);
      this.bumpVersion(item.id, now);
      this.addEvent(item.id, user.id, 'feedback_rejected', { feedbackId: fb.id, note }, note || null, now);
      if (fb.author_id !== user.id) {
        this.core.notifications.enqueue({
          eventType: 'feedback_rejected',
          itemId: item.id,
          meetingId: item.source_meeting_id,
          recipientUserId: fb.author_id,
          recipientRole: 'reviewer',
          version: `fb:${getItemRow(this.core, item.id).version}`,
          title: `反馈未采纳：${item.title}`,
          body: `组织者未采纳你的反馈。${note ? `说明：${note}` : ''}`,
          link: `/items/${item.id}`,
        });
      }
      return { status: 'rejected', summaryVersion: null, summary: null };
    });
    this.fireDispatch();
    this.core.audit(user.id, 'item.review_feedback', 'item', item.id, { feedbackId: fb.id, decision: input.decision });
    return { ok: true, feedbackId: fb.id, ...result };
  }

  getEvidenceForDownload(user: SessionUser, evidenceId: string): { absPath: string; filename: string; mimeType: string } {
    const ev = this.core.db.get<EvidenceRow>('SELECT * FROM submission_evidence WHERE id = ?', evidenceId);
    if (!ev) throw notFound('附件不存在');
    const sub = this.core.db.get<SubmissionRow>('SELECT * FROM submissions WHERE id = ?', ev.submission_id);
    if (!sub) throw notFound('提交记录不存在');
    const item = getItemRow(this.core, sub.item_id);
    if (!canViewItemFull(this.core, user.id, item)) throw forbidden('没有权限下载该附件');
    if (!ev.stored_path) throw notFound('该证据没有可下载的文件');
    return {
      absPath: this.core.materials.absPath(ev.stored_path),
      filename: ev.original_filename || path.basename(ev.stored_path),
      mimeType: ev.mime_type || 'application/octet-stream',
    };
  }
}
