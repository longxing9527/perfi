export interface StatusMeta {
  label: string;
  cls: string;
}

export const ITEM_STATUS: Record<string, StatusMeta> = {
  in_progress: { label: '执行中', cls: 'pill-blue' },
  pending_acceptance: { label: '待 AI 验收', cls: 'pill-purple' },
  pending_review: { label: '待人工复核', cls: 'pill-amber' },
  done: { label: '已办结', cls: 'pill-green' },
  revoked: { label: '已撤销', cls: 'pill-gray' },
};

export function itemStatus(s: string | null | undefined): StatusMeta {
  return ITEM_STATUS[String(s ?? '')] ?? { label: String(s ?? '-'), cls: 'pill-gray' };
}

export const MATERIAL_STATUS: Record<string, StatusMeta> = {
  pending: { label: '排队中', cls: 'pill-gray' },
  processing: { label: '处理中', cls: 'pill-blue' },
  retrying: { label: '重试中', cls: 'pill-amber' },
  ready: { label: '已就绪', cls: 'pill-green' },
  failed: { label: '失败', cls: 'pill-red' },
};

export function materialStatus(s: string | null | undefined): StatusMeta {
  return MATERIAL_STATUS[String(s ?? '')] ?? { label: String(s ?? '-'), cls: 'pill-gray' };
}

export const SEG_MATCH: Record<string, StatusMeta> = {
  matched: { label: '已匹配', cls: 'pill-green' },
  uncertain: { label: '待确认', cls: 'pill-amber' },
  unmatched: { label: '未匹配', cls: 'pill-gray' },
  overlap: { label: '重叠/不确定', cls: 'pill-purple' },
  manual: { label: '已手动标注', cls: 'pill-blue' },
};

export function segMatch(s: string | null | undefined): StatusMeta {
  return SEG_MATCH[String(s ?? '')] ?? { label: String(s ?? '-'), cls: 'pill-gray' };
}

export const SUBMISSION_STATUS: Record<string, StatusMeta> = {
  pending: { label: '待验收', cls: 'pill-purple' },
  pending_review: { label: '待人工复核', cls: 'pill-amber' },
  accepted: { label: '已通过', cls: 'pill-green' },
  returned: { label: '已退回补充', cls: 'pill-red' },
  superseded: { label: '已被新提交替代', cls: 'pill-gray' },
  cancelled: { label: '已撤销', cls: 'pill-gray' },
};

export function submissionStatus(s: string | null | undefined): StatusMeta {
  return SUBMISSION_STATUS[String(s ?? '')] ?? { label: String(s ?? '-'), cls: 'pill-gray' };
}

export const ENROLLMENT_STATUS: Record<string, StatusMeta> = {
  draft: { label: '待提交', cls: 'pill-blue' },
  rejected: { label: '未通过', cls: 'pill-red' },
  completed: { label: '已完成', cls: 'pill-green' },
};

export const ENROLLMENT_MODE: Record<string, string> = {
  mic: '麦克风 3 段短句',
  upload: '上传单人录音',
  history: '历史单人片段',
};

export const CHANNEL_LABEL: Record<string, string> = {
  inapp: '站内通知',
  email: '邮件',
  webhook: 'Webhook',
};

export const OUTBOX_STATUS: Record<string, StatusMeta> = {
  pending: { label: '待发送', cls: 'pill-blue' },
  sent: { label: '已发送', cls: 'pill-green' },
  failed: { label: '发送失败', cls: 'pill-red' },
  cancelled: { label: '已取消（过期）', cls: 'pill-gray' },
};

export const EVENT_LABEL: Record<string, string> = {
  published: '发布事项',
  progress: '更新进展',
  blocked: '标记受阻',
  unblocked: '解除受阻',
  help: '请求协助',
  extension_requested: '申请延期',
  extension_approved: '批准延期',
  extension_rejected: '驳回延期',
  submitted: '提交验收结果',
  auto_closed: 'AI 验收通过并自动办结',
  ai_flagged_review: 'AI 转人工复核',
  review_closed: '复核通过并办结',
  review_returned: '复核退回补充',
  reassigned: '改派负责人',
  revoked: '撤销事项',
  reopened: '重新打开事项',
  reviewer_changed: '变更复核人',
  public_summary_updated: '更新公开摘要',
  feedback_submitted: '提交反馈',
  feedback_approved: '采纳反馈并更新公开摘要',
  feedback_rejected: '驳回反馈',
};

export function eventLabel(t: string): string {
  return EVENT_LABEL[t] ?? t;
}

export function eventDetail(ev: { type: string; payload?: Record<string, any>; reason?: string | null }): string {
  const p = ev.payload ?? {};
  switch (ev.type) {
    case 'progress':
      return String(p.note ?? '');
    case 'blocked':
    case 'unblocked':
      return String(p.note ?? ev.reason ?? '');
    case 'help':
      return String(p.message ?? '');
    case 'extension_requested':
      return `申请将期限改为 ${p.newDueDate ?? ''}：${p.reason ?? ''}`;
    case 'extension_approved':
      return `期限由 ${p.oldDue ?? ''} 调整为 ${p.newDue ?? ''}`;
    case 'extension_rejected':
      return `申请改至 ${p.requestedDue ?? ''} 未获批准${p.note ? '：' + p.note : ''}`;
    case 'submitted':
      return `第 ${p.version ?? '?'} 版提交${p.isLate ? '（逾期提交）' : ''}，附件 ${p.evidenceCount ?? 0} 份`;
    case 'auto_closed':
      return String(p.summary ?? '');
    case 'ai_flagged_review':
      return String(p.summary ?? p.reason ?? '');
    case 'review_closed':
      return `通过第 ${p.version ?? '?'} 版提交${p.note ? '：' + p.note : ''}`;
    case 'review_returned':
      return `退回第 ${p.version ?? '?'} 版提交：${p.note ?? ''}`;
    case 'reassigned':
      return `由 ${p.fromOwnerName ?? ''} 改派给 ${p.toOwnerName ?? ''}${p.reason ? '：' + p.reason : ''}`;
    case 'revoked':
      return String(ev.reason ?? p.reason ?? '');
    case 'reopened':
      return String(ev.reason ?? p.reason ?? '');
    case 'published':
      return `负责人期限 ${p.dueDate ?? ''}`;
    case 'public_summary_updated':
      return String(p.summary ?? '');
    case 'feedback_submitted':
      return String(p.content ?? '');
    case 'feedback_approved':
      return String(p.summary ?? '');
    case 'feedback_rejected':
      return String(ev.reason ?? p.note ?? '');
    default:
      return String(ev.reason ?? '');
  }
}

function tzOrDefault(tz?: string): string | undefined {
  return tz && tz.trim() ? tz : undefined;
}

export function fmtDateTime(iso: string | null | undefined, tz?: string): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: tzOrDefault(tz),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d);
  } catch {
    return d.toLocaleString('zh-CN');
  }
}

export function fmtDate(iso: string | null | undefined, tz?: string): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  try {
    return new Intl.DateTimeFormat('zh-CN', { timeZone: tzOrDefault(tz), year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  } catch {
    return d.toLocaleDateString('zh-CN');
  }
}

export function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '';
  const total = Math.max(0, Math.round(Number(ms) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function fmtBytes(n: number | null | undefined): string {
  const v = Number(n ?? 0);
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(1)} MB`;
}

export function fieldOriginLabel(origin: string | undefined): string {
  if (origin === 'ai') return 'AI 补充';
  if (origin === 'manual') return '人工修改';
  if (origin === 'original') return '原文';
  return 'AI';
}

export function nowLocalInput(): string {
  const d = new Date();
  const pad = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function todayDateStr(tz?: string): string {
  const now = new Date();
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tzOrDefault(tz), year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    return parts;
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

export function errorList(details: unknown): string[] {
  const errs = (details as { errors?: { message?: string }[] } | null)?.errors;
  if (!Array.isArray(errs)) return [];
  return errs.map((e) => String(e?.message ?? '')).filter(Boolean);
}
