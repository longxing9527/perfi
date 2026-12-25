import type { Core } from '../core.ts';
import { dateInTz, diffDays } from '../lib/time.ts';
import type { EnqueueInput } from './notifications.ts';
import type { ItemRow } from './rows.ts';

export class ReminderService {
  core: Core;

  constructor(core: Core) {
    this.core = core;
  }

  private userName(id: string): string {
    return this.core.db.get<{ display_name: string }>('SELECT display_name FROM users WHERE id = ?', id)?.display_name ?? '';
  }

  private recipientsFor(target: 'owner' | 'organizer' | 'both', item: ItemRow): { userId: string; role: 'owner' | 'organizer' }[] {
    const out: { userId: string; role: 'owner' | 'organizer' }[] = [];
    if (target === 'owner' || target === 'both') out.push({ userId: item.owner_id, role: 'owner' });
    if (target === 'organizer' || target === 'both') out.push({ userId: item.organizer_id, role: 'organizer' });
    return out;
  }

  /**
   * Evaluate reminder rules for the given moment and enqueue due notifications.
   * Only items in execution (in_progress) are eligible: pending acceptance/review pauses nudges, done/revoked stop them.
   * Missed reminders during downtime are caught up only when still valid for the latest state (no stale nudges).
   */
  async tick(nowInput?: Date): Promise<{ enqueued: number }> {
    const now = nowInput ?? this.core.now();
    const tz = this.core.settings.getOrg().timezone;
    const today = dateInTz(now, tz);
    const rules = this.core.settings.getReminders();
    const items = this.core.db.all<ItemRow>("SELECT * FROM items WHERE status = 'in_progress'");
    const toEnqueue: EnqueueInput[] = [];
    for (const item of items) {
      const daysLeft = diffDays(item.due_date, today); // positive = before due, negative = overdue
      const overdueDays = -daysLeft;
      const cycleVersion = `c${item.cycle}:${item.due_date}`;
      const base = {
        itemId: item.id,
        meetingId: item.source_meeting_id,
        link: `/items/${item.id}`,
      };
      // Day-before reminder: valid only when due date is still ahead and the configured lead window has arrived.
      if (rules.dueBeforeDays > 0 && daysLeft >= 1 && daysLeft <= rules.dueBeforeDays) {
        const left = daysLeft;
        toEnqueue.push({
          ...base,
          eventType: 'reminder_due_before',
          recipientUserId: item.owner_id,
          recipientRole: 'owner',
          version: cycleVersion,
          title: `截止提醒：${item.title} 将于 ${item.due_date} 截止`,
          body: `事项「${item.title}」还有 ${left} 天截止（${item.due_date}）。如遇困难请提前更新进展、申请延期或请求协助。`,
        });
      }
      // Due-day reminder.
      if (rules.dueToday && daysLeft === 0) {
        toEnqueue.push({
          ...base,
          eventType: 'reminder_due_today',
          recipientUserId: item.owner_id,
          recipientRole: 'owner',
          version: cycleVersion,
          title: `今天截止：${item.title}`,
          body: `事项「${item.title}」今天（${item.due_date}）截止，请尽快提交结果；如需延期请先申请。`,
        });
      }
      // Overdue rules.
      for (const [ruleKey, cfg, eventType] of [
        ['overdueAsk', rules.overdueAsk, 'reminder_overdue_ask'],
        ['overdueEscalate', rules.overdueEscalate, 'reminder_overdue_escalate'],
      ] as const) {
        if (!cfg.enabled) continue;
        if (overdueDays < cfg.afterDays) continue;
        const bucket = cfg.repeatEveryDays > 0 ? 1 + Math.floor((overdueDays - cfg.afterDays) / cfg.repeatEveryDays) : 0;
        for (const rcpt of this.recipientsFor(cfg.target, item)) {
          const isOwner = rcpt.role === 'owner';
          const title = isOwner
            ? ruleKey === 'overdueEscalate'
              ? `事项逾期 ${overdueDays} 天：${item.title}`
              : `事项已逾期，请更新进度：${item.title}`
            : `逾期提醒：${item.title}（负责人 ${this.userName(item.owner_id)}）`;
          const body = isOwner
            ? `事项「${item.title}」已超过截止日期 ${item.due_date} ${overdueDays} 天，当前仍在执行中。请更新进展、提交结果或申请延期；如需帮助可请求协助。`
            : `${this.userName(item.owner_id)} 负责的事项「${item.title}」已逾期 ${overdueDays} 天（截止 ${item.due_date}），目前仍处于执行中，请关注进度或与负责人沟通。`;
          toEnqueue.push({
            ...base,
            eventType,
            recipientUserId: rcpt.userId,
            recipientRole: rcpt.role,
            version: cycleVersion,
            dedupeSuffix: `b${bucket}`,
            title,
            body,
            extra: { overdueDays, rule: ruleKey, bucket },
          });
        }
      }
    }
    const inserted = this.core.db.tx(() => this.core.notifications.enqueueMany(toEnqueue));
    if (inserted > 0) {
      this.core.audit(null, 'reminders.enqueued', 'system', 'reminders', { count: inserted });
    }
    await this.core.notifications.dispatchPending();
    return { enqueued: inserted };
  }
}
