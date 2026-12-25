import type { Core } from '../core.ts';
import { parseJson } from '../db/database.ts';
import { ProviderError } from '../lib/errors.ts';
import { nowIso } from '../lib/time.ts';
import { createActiveTextProvider } from '../providers/text/index.ts';
import type { CriterionResult, VerifyEvidenceDoc, VerifyInput, VerifyResult } from '../providers/text/types.ts';
import { effectiveReviewerId, getItemRow } from './access.ts';
import type { EvidenceRow, ItemRow, SubmissionRow } from './rows.ts';

export interface ValidatedVerifyResult {
  criteria: CriterionResult[];
  decision: 'pass' | 'review';
  doubts: string[];
  summary: string;
  rawDecision: string;
  modelVersion: string;
  drafts: string[];
}

export class AcceptanceService {
  core: Core;

  constructor(core: Core) {
    this.core = core;
  }

  private getSubmission(id: string): SubmissionRow | undefined {
    return this.core.db.get<SubmissionRow>('SELECT * FROM submissions WHERE id = ?', id);
  }

  private buildDocs(submission: SubmissionRow): VerifyEvidenceDoc[] {
    const docs: VerifyEvidenceDoc[] = [];
    docs.push({ id: 'note', name: '提交说明', kind: 'note', text: submission.note || '', readable: true });
    const rows = this.core.db.all<EvidenceRow>("SELECT * FROM submission_evidence WHERE submission_id = ? AND kind = 'file' ORDER BY created_at ASC", submission.id);
    for (const r of rows) {
      const name = r.original_filename || '附件';
      const readable = Boolean(r.extractable);
      docs.push({
        id: r.id,
        name,
        kind: 'file',
        readable,
        text: readable ? `${name}\n${r.text_content || ''}` : name,
      });
    }
    return docs;
  }

  private validateResult(
    criteriaSnapshot: string[],
    docs: VerifyEvidenceDoc[],
    raw: VerifyResult,
    modelVersion: string,
  ): ValidatedVerifyResult {
    if (!raw || !Array.isArray(raw.criteria) || raw.criteria.length !== criteriaSnapshot.length) {
      throw new ProviderError('invalid_response', '模型验收结果的标准数量与验收标准快照不一致');
    }
    for (let i = 0; i < criteriaSnapshot.length; i++) {
      if (String(raw.criteria[i]?.criterion ?? '').trim() !== criteriaSnapshot[i].trim()) {
        throw new ProviderError('invalid_response', `模型验收结果第 ${i + 1} 条标准与快照不一致`);
      }
    }
    const combined = docs.map((d) => `${d.name}\n${d.text}`).join('\n');
    const combinedCollapsed = combined.replace(/[ \t]+/g, ' ');
    const locatable = (quote: string): boolean => {
      const q = quote.trim();
      if (q.length < 2) return false;
      if (combined.includes(q)) return true;
      return combinedCollapsed.includes(q.replace(/[ \t]+/g, ' '));
    };
    const doubts: string[] = [];
    const validationNotes: string[] = [];
    for (const doc of docs) {
      if (!doc.readable) {
        doubts.push(`附件无法读取：${doc.name}`);
        validationNotes.push(`存在不可读附件 ${doc.name}，强制转人工复核`);
      }
    }
    const criteria: CriterionResult[] = [];
    for (let i = 0; i < raw.criteria.length; i++) {
      const c = raw.criteria[i];
      const crit = criteriaSnapshot[i];
      const locatedEvidence: { source: string; quote: string }[] = [];
      const localDoubts: string[] = Array.isArray(c.doubts) ? c.doubts.map((d) => String(d)).filter((d) => d.trim()) : [];
      for (const ev of Array.isArray(c.evidence) ? c.evidence : []) {
        const source = String(ev?.source ?? '').trim() || '材料';
        const quote = String(ev?.quote ?? '').trim();
        if (locatable(quote)) {
          if (!locatedEvidence.some((x) => x.source === source && x.quote === quote)) locatedEvidence.push({ source, quote: quote.slice(0, 500) });
        } else {
          localDoubts.push(`验收证据引用无法在材料中定位：「${quote.slice(0, 80)}」`);
        }
      }
      let met = c.met === true;
      if (met && locatedEvidence.length === 0) {
        met = false;
        localDoubts.push(`标准「${crit}」缺少可定位的证据支持`);
      }
      if (!met && localDoubts.length === 0) localDoubts.push(`标准「${crit}」未满足`);
      if (!met) validationNotes.push(`第 ${i + 1} 条标准未满足`);
      for (const d of localDoubts) doubts.push(d);
      criteria.push({
        criterion: crit,
        met,
        evidence: locatedEvidence,
        ...(localDoubts.length ? { doubts: [...new Set(localDoubts)] } : {}),
      });
    }
    for (const d of Array.isArray(raw.doubts) ? raw.doubts : []) {
      if (typeof d === 'string' && d.trim()) doubts.push(d.trim());
    }
    const uniqueDoubts = [...new Set(doubts)];
    const allMet = criteria.every((c) => c.met && c.evidence.length > 0);
    let decision: 'pass' | 'review' = raw.decision === 'pass' && allMet && uniqueDoubts.length === 0 ? 'pass' : 'review';
    if (raw.decision === 'pass' && decision !== 'pass') {
      validationNotes.push('模型原始结论为通过，但未通过服务端证据校验，已强制转人工复核');
    }
    if (decision === 'pass' && uniqueDoubts.length > 0) decision = 'review';
    const summary =
      raw.decision === 'pass' && decision !== 'pass'
        ? `${String(raw.summary ?? '').slice(0, 400)}（服务端校验未通过，已转人工复核）`.trim()
        : String(raw.summary ?? '').slice(0, 500) || (decision === 'pass' ? '全部验收标准均有可定位证据支持' : '存在疑点，转人工复核');
    return {
      criteria,
      decision,
      doubts: uniqueDoubts,
      summary,
      rawDecision: raw.decision,
      modelVersion,
      drafts: validationNotes,
    };
  }

  private notifyReviewer(item: ItemRow, submission: SubmissionRow, validated: ValidatedVerifyResult, now: string): void {
    const reviewerId = effectiveReviewerId(item);
    const doubts = validated.doubts.slice(0, 3).join('；');
    this.core.notifications.enqueue({
      eventType: 'review_required',
      itemId: item.id,
      meetingId: item.source_meeting_id,
      recipientUserId: reviewerId,
      recipientRole: 'reviewer',
      version: item.cycle * 10000 + submission.version,
      title: `待复核：${item.title}`,
      body: `AI 验收存疑并转人工复核：${doubts || '存在未满足的验收标准'}。请查看证据后选择办结或退回补充。`,
      link: `/items/${item.id}`,
    });
  }

  async runAcceptance(submissionId: string): Promise<{ skipped: boolean; decision?: string }> {
    const sub = this.getSubmission(submissionId);
    if (!sub) return { skipped: true };
    const item = this.core.db.get<ItemRow>('SELECT * FROM items WHERE id = ?', sub.item_id);
    if (!item) return { skipped: true };
    if (!sub.is_latest || item.latest_submission_id !== sub.id || sub.status !== 'pending_acceptance' || item.status !== 'pending_acceptance') {
      return { skipped: true };
    }
    const criteria = parseJson<string[]>(sub.criteria_snapshot, []);
    const docs = this.buildDocs(sub);
    const active = createActiveTextProvider(this.core);
    const input: VerifyInput = {
      itemTitle: item.title,
      requirement: item.requirement,
      criteria,
      submissionNote: sub.note,
      evidenceDocs: docs,
    };
    let raw: VerifyResult;
    try {
      raw = await active.provider.verify(input);
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      throw new ProviderError('server', e instanceof Error ? e.message : '验收服务异常');
    }
    const validated = this.validateResult(criteria, docs, raw, active.version);
    const now = nowIso(this.core.now());
    const outcome = this.core.db.tx((): { skipped: boolean; decision?: string } => {
      // Re-check inside the write transaction: an old acceptance result must never override a newer submission.
      const curSub = this.getSubmission(submissionId);
      const curItem = this.core.db.get<ItemRow>('SELECT * FROM items WHERE id = ?', sub.item_id);
      if (!curSub || !curItem) return { skipped: true };
      if (!curSub.is_latest || curItem.latest_submission_id !== curSub.id || curSub.status !== 'pending_acceptance' || curItem.status !== 'pending_acceptance') {
        return { skipped: true };
      }
      if (validated.decision === 'pass') {
        this.core.db.run(
          "UPDATE submissions SET status = 'accepted', ai_result = ?, model_version = ?, decided_at = ?, decided_by = 'ai', ai_attempts = ai_attempts + 1, updated_at = ? WHERE id = ? AND is_latest = 1 AND status = 'pending_acceptance'",
          JSON.stringify(validated),
          active.version,
          now,
          now,
          curSub.id,
        );
        this.core.db.run(
          "UPDATE items SET status = 'done', closed_at = ?, close_reason = 'ai_accepted', version = version + 1, updated_at = ? WHERE id = ?",
          now,
          now,
          curItem.id,
        );
        const newItem = getItemRow(this.core, curItem.id);
        this.core.db.run(
          "INSERT INTO item_events(id, item_id, actor_id, type, payload, reason, created_at) VALUES(?, ?, 'ai', 'auto_closed', ?, ?, ?)",
          `${curSub.id}_ac`,
          curItem.id,
          JSON.stringify({ submissionId: curSub.id, version: curSub.version, summary: validated.summary, criteria: validated.criteria, modelVersion: active.version }),
          validated.summary,
          now,
        );
        this.core.notifications.cancelPendingReminders(curItem.id);
        this.core.notifications.enqueue({
          eventType: 'item_done',
          itemId: curItem.id,
          meetingId: curItem.source_meeting_id,
          recipientUserId: curItem.owner_id,
          recipientRole: 'owner',
          version: curItem.cycle * 10000 + curSub.version,
          title: `事项已自动办结：${curItem.title}`,
          body: `AI 验收已通过全部验收标准，事项自动办结。${validated.summary}`,
          link: `/items/${curItem.id}`,
        });
        void newItem;
        return { skipped: false, decision: 'pass' };
      }
      this.core.db.run(
        "UPDATE submissions SET status = 'pending_review', ai_result = ?, model_version = ?, ai_attempts = ai_attempts + 1, updated_at = ? WHERE id = ? AND is_latest = 1 AND status = 'pending_acceptance'",
        JSON.stringify(validated),
        active.version,
        now,
        curSub.id,
      );
      this.core.db.run(
        "UPDATE items SET status = 'pending_review', version = version + 1, updated_at = ? WHERE id = ?",
        now,
        curItem.id,
      );
      const updatedItem = getItemRow(this.core, curItem.id);
      this.core.db.run(
        "INSERT INTO item_events(id, item_id, actor_id, type, payload, reason, created_at) VALUES(?, ?, 'ai', 'ai_flagged_review', ?, ?, ?)",
        `${curSub.id}_rv`,
        curItem.id,
        JSON.stringify({
          submissionId: curSub.id,
          version: curSub.version,
          summary: validated.summary,
          doubts: validated.doubts,
          criteria: validated.criteria,
          modelVersion: active.version,
        }),
        validated.doubts.slice(0, 3).join('；') || validated.summary,
        now,
      );
      this.notifyReviewer(updatedItem, curSub, validated, now);
      return { skipped: false, decision: 'review' };
    });
    if (!outcome.skipped) {
      this.core.audit('ai', 'item.acceptance', 'item', sub.item_id, { submissionId, decision: outcome.decision, version: sub.version });
      void this.core.notifications.dispatchPending().catch(() => undefined);
    }
    return outcome;
  }

  recordAttemptFailure(submissionId: string, attempt: number, message: string): void {
    const now = nowIso(this.core.now());
    this.core.db.run(
      "UPDATE submissions SET ai_attempts = ?, ai_result = ?, updated_at = ? WHERE id = ? AND is_latest = 1 AND status = 'pending_acceptance'",
      attempt,
      JSON.stringify({ decision: 'review', status: 'retrying', error: message.slice(0, 400), attempts: attempt, criteria: [], doubts: [`模型验收服务暂不可用，正在重试（第 ${attempt} 次）：${message.slice(0, 160)}`], summary: '模型验收服务中断，保留待验收并重试' }),
      now,
      submissionId,
    );
  }

  failToReview(submissionId: string, errorMessage: string, attempts: number): void {
    const now = nowIso(this.core.now());
    this.core.db.tx(() => {
      const sub = this.getSubmission(submissionId);
      if (!sub) return;
      const item = this.core.db.get<ItemRow>('SELECT * FROM items WHERE id = ?', sub.item_id);
      if (!item) return;
      if (!sub.is_latest || item.latest_submission_id !== sub.id || sub.status !== 'pending_acceptance' || item.status !== 'pending_acceptance') return;
      const validated: ValidatedVerifyResult = {
        criteria: [],
        decision: 'review',
        doubts: [`模型验收服务重试耗尽（${attempts} 次）：${errorMessage.slice(0, 200)}`],
        summary: '模型验收服务中断，重试耗尽后转人工复核',
        rawDecision: 'error',
        modelVersion: 'unavailable',
        drafts: [],
      };
      this.core.db.run(
        "UPDATE submissions SET status = 'pending_review', ai_result = ?, model_version = 'unavailable', ai_attempts = ?, updated_at = ? WHERE id = ?",
        JSON.stringify(validated),
        attempts,
        now,
        sub.id,
      );
      this.core.db.run("UPDATE items SET status = 'pending_review', version = version + 1, updated_at = ? WHERE id = ?", now, item.id);
      const updatedItem = getItemRow(this.core, item.id);
      this.core.db.run(
        "INSERT INTO item_events(id, item_id, actor_id, type, payload, reason, created_at) VALUES(?, ?, 'ai', 'ai_flagged_review', ?, ?, ?)",
        `${sub.id}_ex`,
        item.id,
        JSON.stringify({ submissionId: sub.id, version: sub.version, summary: validated.summary, doubts: validated.doubts, criteria: [], error: errorMessage.slice(0, 300) }),
        validated.doubts[0],
        now,
      );
      this.notifyReviewer(updatedItem, sub, validated, now);
    });
    void this.core.notifications.dispatchPending().catch(() => undefined);
  }
}
