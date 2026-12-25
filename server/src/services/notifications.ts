import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import type { Core } from '../core.ts';
import { parseJson } from '../db/database.ts';
import { newId } from '../lib/ids.ts';
import { nowIso } from '../lib/time.ts';

export type NotifyChannel = 'inapp' | 'email' | 'webhook';

export interface EnqueueInput {
  eventType: string;
  itemId?: string | null;
  meetingId?: string | null;
  recipientUserId: string;
  version: number | string;
  title: string;
  body: string;
  link?: string;
  recipientRole?: 'owner' | 'organizer' | 'reviewer';
  extra?: Record<string, unknown>;
  dedupeSuffix?: string;
  channels?: NotifyChannel[];
}

interface OutboxRow {
  id: string;
  channel: NotifyChannel;
  event_type: string;
  item_id: string | null;
  meeting_id: string | null;
  recipient_user_id: string;
  item_version: number;
  dedupe_key: string;
  payload: string;
  status: string;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  next_attempt_at: string;
  created_at: string;
  sent_at: string | null;
}

interface UserBrief {
  id: string;
  display_name: string;
  email: string;
}

interface ItemBrief {
  id: string;
  title: string;
  requirement: string;
  owner_id: string;
  organizer_id: string;
  reviewer_id: string | null;
  due_date: string;
  original_due_date: string;
  acceptance_criteria: string;
  status: string;
  origin_excerpt: string;
  public_summary: string;
  progress_confirmed_at: string | null;
  source_meeting_id: string | null;
  version: number;
}

export class NotificationsService {
  core: Core;

  constructor(core: Core) {
    this.core = core;
  }

  private getUser(id: string): UserBrief | undefined {
    return this.core.db.get<UserBrief>('SELECT id, display_name, email FROM users WHERE id = ?', id);
  }

  private getItem(id: string | null | undefined): ItemBrief | undefined {
    if (!id) return undefined;
    return this.core.db.get<ItemBrief>('SELECT * FROM items WHERE id = ?', id);
  }

  /** Payload for external channels: strictly limited to what the recipient may see. */
  private scopedItemFor(userId: string, item: ItemBrief | undefined): Record<string, unknown> | null {
    if (!item) return null;
    const isFull = userId === item.owner_id || userId === item.organizer_id || userId === item.reviewer_id;
    if (!isFull) {
      return {
        id: item.id,
        title: item.title,
        publicSummary: item.public_summary,
        status: item.status,
        progressConfirmedAt: item.progress_confirmed_at,
      };
    }
    return {
      id: item.id,
      title: item.title,
      requirement: item.requirement,
      dueDate: item.due_date,
      originalDueDate: item.original_due_date,
      acceptanceCriteria: parseJson<string[]>(item.acceptance_criteria, []),
      status: item.status,
      originExcerpt: parseJson<{ quote: string }[]>(item.origin_excerpt, []).map((q) => q.quote),
      ...(userId !== item.owner_id
        ? {
            publicSummary: item.public_summary,
            progressConfirmedAt: item.progress_confirmed_at,
            latestProgress: item.progress_confirmed_at,
          }
        : {}),
    };
  }

  private channelsFor(input: EnqueueInput, recipientEmail: string | undefined): NotifyChannel[] {
    if (input.channels) return input.channels;
    const channels: NotifyChannel[] = ['inapp'];
    const email = this.core.settings.getEmail();
    if (email.enabled && recipientEmail) channels.push('email');
    const webhook = this.core.settings.getWebhook();
    if (webhook.enabled && webhook.url) channels.push('webhook');
    return channels;
  }

  /** Insert outbox rows. Deduped by item/version/event/recipient/channel. Call inside or outside a transaction. */
  enqueueMany(inputs: EnqueueInput[]): number {
    let inserted = 0;
    const now = nowIso(this.core.now());
    for (const input of inputs) {
      const recipient = this.getUser(input.recipientUserId);
      if (!recipient) continue;
      const item = this.getItem(input.itemId);
      const channels = this.channelsFor(input, recipient.email);
      for (const channel of channels) {
        const suffix = input.dedupeSuffix ? `:${input.dedupeSuffix}` : '';
        const dedupeKey = `${input.itemId ?? input.meetingId ?? 'org'}:${input.version}:${input.eventType}:${input.recipientUserId}:${channel}${suffix}`;
        const existing = this.core.db.get<{ id: string }>('SELECT id FROM notification_outbox WHERE dedupe_key = ?', dedupeKey);
        if (existing) continue;
        const id = newId('ob');
        const payload: Record<string, unknown> = {
          eventId: id,
          event: input.eventType,
          createdAt: now,
          recipient: { id: recipient.id, displayName: recipient.display_name },
          title: input.title,
          body: input.body,
          link: input.link ?? (input.itemId ? `/items/${input.itemId}` : undefined),
          recipientRole: input.recipientRole ?? null,
          item: this.scopedItemFor(input.recipientUserId, item),
          ...(input.extra ?? {}),
        };
        try {
          this.core.db.run(
            `INSERT INTO notification_outbox(id, channel, event_type, item_id, meeting_id, recipient_user_id, item_version, dedupe_key, payload, status, attempts, max_attempts, next_attempt_at, created_at)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, 3, ?, ?)`,
            id,
            channel,
            input.eventType,
            input.itemId ?? null,
            input.meetingId ?? null,
            input.recipientUserId,
            typeof input.version === 'number' ? input.version : 0,
            dedupeKey,
            JSON.stringify(payload),
            now,
            now,
          );
          inserted += 1;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (!msg.includes('UNIQUE')) throw e;
        }
      }
    }
    return inserted;
  }

  enqueue(input: EnqueueInput): number {
    return this.enqueueMany([input]);
  }

  cancelPendingForOwner(itemId: string, ownerId: string, onlyReminders = false): number {
    const rows = this.core.db.all<OutboxRow>(
      "SELECT * FROM notification_outbox WHERE status = 'pending' AND item_id = ? AND recipient_user_id = ?",
      itemId,
      ownerId,
    );
    let cancelled = 0;
    for (const row of rows) {
      const payload = parseJson<Record<string, unknown>>(row.payload, {});
      const isReminder = row.event_type.startsWith('reminder_') || payload.recipientRole === 'owner' && row.event_type === 'published';
      if (onlyReminders && !isReminder) continue;
      if (row.channel === 'inapp') continue;
      this.core.db.run(
        "UPDATE notification_outbox SET status = 'cancelled', last_error = '接收人已变化或任务状态已变化，取消发送' WHERE id = ?",
        row.id,
      );
      cancelled += 1;
    }
    return cancelled;
  }

  cancelPendingReminders(itemId: string): number {
    const res = this.core.db.run(
      "UPDATE notification_outbox SET status = 'cancelled', last_error = '事项状态已变化，暂停或停止催办' WHERE status = 'pending' AND item_id = ? AND (event_type LIKE 'reminder_%' OR event_type = 'overdue_%')",
      itemId,
    );
    return res.changes;
  }

  private async sendEmail(row: OutboxRow, payload: Record<string, unknown>, recipient: UserBrief): Promise<void> {
    const cfg = this.core.settings.getEmail();
    const password = this.core.settings.decryptSecret(cfg.passwordEnc);
    if (!cfg.host || !cfg.from) throw new Error('邮件渠道未配置完整');
    const transporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: cfg.username ? { user: cfg.username, pass: password } : undefined,
      connectionTimeout: cfg.timeoutMs,
      greetingTimeout: cfg.timeoutMs,
      socketTimeout: cfg.timeoutMs,
    });
    const item = payload.item as { id?: string } | null;
    const linkBase = process.env.PERFI_PUBLIC_URL || '';
    const link = typeof payload.link === 'string' ? `${linkBase}${payload.link}` : '';
    await transporter.sendMail({
      from: cfg.from,
      to: recipient.email,
      subject: `[Perfi] ${String(payload.title ?? row.event_type)}`,
      text: `${String(payload.body ?? '')}\n\n${link ? `查看：${link}\n` : ''}事件编号：${row.id}\n事项：${item?.id ?? row.item_id ?? '-'}`,
    });
    transporter.close();
  }

  private async sendWebhook(row: OutboxRow, payload: Record<string, unknown>): Promise<void> {
    const cfg = this.core.settings.getWebhook();
    if (!cfg.url) throw new Error('Webhook 地址未配置');
    if (!/^https?:\/\//i.test(cfg.url)) throw new Error('Webhook 地址必须是 http/https');
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Perfi-Event': row.event_type,
      'X-Perfi-Event-Id': row.id,
      'User-Agent': 'Perfi-Webhook/0.1',
    };
    const secret = this.core.settings.decryptSecret(cfg.secretEnc);
    if (secret) {
      headers['X-Perfi-Signature'] = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
    }
    const res = await fetch(cfg.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(cfg.timeoutMs) });
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`Webhook 响应 ${res.status}${text ? `：${text}` : ''}`);
    }
  }

  private shouldCancel(row: OutboxRow, payload: Record<string, unknown>): string | null {
    const isReminder = row.event_type.startsWith('reminder_') || row.event_type.startsWith('overdue_');
    if (!isReminder) return null;
    const item = this.getItem(row.item_id);
    if (!item) return '事项不存在';
    if (item.status !== 'in_progress') return '事项已不处于执行中，取消提醒';
    const role = payload.recipientRole;
    if (role === 'owner' && item.owner_id !== row.recipient_user_id) return '负责人已变更，取消发送给原负责人';
    if (role === 'organizer' && item.organizer_id !== row.recipient_user_id) return '组织者已变更，取消发送';
    return null;
  }

  private async dispatchRow(row: OutboxRow): Promise<void> {
    const now = nowIso(this.core.now());
    const payload = parseJson<Record<string, unknown>>(row.payload, {});
    const cancelReason = this.shouldCancel(row, payload);
    if (cancelReason) {
      this.core.db.run("UPDATE notification_outbox SET status = 'cancelled', last_error = ? WHERE id = ?", cancelReason, row.id);
      return;
    }
    try {
      if (row.channel === 'inapp') {
        const dedupe = row.dedupe_key;
        this.core.db.run(
          `INSERT OR IGNORE INTO notifications(id, user_id, type, title, body, link, item_id, meeting_id, dedupe_key, created_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          newId('n'),
          row.recipient_user_id,
          row.event_type,
          String(payload.title ?? ''),
          String(payload.body ?? ''),
          typeof payload.link === 'string' ? payload.link : null,
          row.item_id,
          row.meeting_id,
          dedupe,
          now,
        );
      } else if (row.channel === 'email') {
        const recipient = this.getUser(row.recipient_user_id);
        if (!recipient) throw new Error('接收人不存在');
        await this.sendEmail(row, payload, recipient);
      } else if (row.channel === 'webhook') {
        await this.sendWebhook(row, payload);
      }
      this.core.db.run(
        "UPDATE notification_outbox SET status = 'sent', sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ? AND status = 'pending'",
        now,
        row.id,
      );
    } catch (e) {
      const message = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      const attempts = row.attempts + 1;
      const maxAttempts = row.max_attempts;
      if (attempts >= maxAttempts) {
        this.core.db.run(
          "UPDATE notification_outbox SET status = 'failed', attempts = ?, last_error = ? WHERE id = ?",
          attempts,
          message,
          row.id,
        );
      } else {
        const next = new Date(this.core.now().getTime() + this.core.config.retryDelayMs * attempts).toISOString();
        this.core.db.run(
          "UPDATE notification_outbox SET attempts = ?, last_error = ?, next_attempt_at = ? WHERE id = ?",
          attempts,
          message,
          next,
          row.id,
        );
      }
    }
  }

  private queue: Promise<void> = Promise.resolve();

  /** Dispatch due outbox rows. Serialized in-process. */
  dispatchPending(limit = 100): Promise<void> {
    const run = async () => {
      const now = nowIso(this.core.now());
      const rows = this.core.db.all<OutboxRow>(
        "SELECT * FROM notification_outbox WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY created_at ASC LIMIT ?",
        now,
        limit,
      );
      for (const row of rows) {
        await this.dispatchRow(row);
      }
    };
    this.queue = this.queue.then(run, run);
    return this.queue;
  }

  retryOutbox(id: string, actorId: string | null): void {
    const row = this.core.db.get<OutboxRow>('SELECT * FROM notification_outbox WHERE id = ?', id);
    if (!row) throw new Error('发送记录不存在');
    if (row.status !== 'failed') throw new Error('仅失败记录可重试');
    this.core.db.run(
      "UPDATE notification_outbox SET status = 'pending', attempts = 0, next_attempt_at = ?, last_error = NULL WHERE id = ?",
      nowIso(this.core.now()),
      id,
    );
    this.core.audit(actorId, 'outbox.retry', 'outbox', id, {});
  }

  listFailures(limit = 100): Record<string, unknown>[] {
    return this.core.db
      .all<OutboxRow & { recipient_name?: string }>(
        `SELECT o.*, u.display_name AS recipient_name FROM notification_outbox o
         LEFT JOIN users u ON u.id = o.recipient_user_id
         WHERE o.status IN ('failed', 'pending', 'cancelled')
         ORDER BY o.created_at DESC LIMIT ?`,
        limit,
      )
      .map((r) => ({
        id: r.id,
        channel: r.channel,
        eventType: r.event_type,
        recipient: r.recipient_name ?? r.recipient_user_id,
        recipientUserId: r.recipient_user_id,
        itemId: r.item_id,
        status: r.status,
        attempts: r.attempts,
        lastError: r.last_error,
        createdAt: r.created_at,
        sentAt: r.sent_at,
        nextAttemptAt: r.next_attempt_at,
      }));
  }

  async testEmail(override?: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
    const cfg = this.core.settings.getEmail();
    const host = typeof override?.host === 'string' && override.host ? override.host : cfg.host;
    const port = Number(override?.port ?? cfg.port) || 587;
    const secure = typeof override?.secure === 'boolean' ? override.secure : cfg.secure;
    const username = typeof override?.username === 'string' && override.username ? override.username : cfg.username;
    const password = typeof override?.password === 'string' && override.password ? override.password : this.core.settings.decryptSecret(cfg.passwordEnc);
    const timeoutMs = Number(override?.timeoutMs ?? cfg.timeoutMs) || cfg.timeoutMs;
    if (!host) return { ok: false, message: '请先填写 SMTP 主机' };
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: username ? { user: username, pass: password } : undefined,
      connectionTimeout: Math.min(timeoutMs, 8000),
      greetingTimeout: Math.min(timeoutMs, 8000),
      socketTimeout: Math.min(timeoutMs, 8000),
    });
    try {
      await transporter.verify();
      return { ok: true, message: 'SMTP 连接验证成功' };
    } catch (e) {
      return { ok: false, message: `SMTP 连接失败：${e instanceof Error ? e.message : '未知错误'}` };
    } finally {
      transporter.close();
    }
  }

  async testWebhook(override?: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
    const cfg = this.core.settings.getWebhook();
    const url = typeof override?.url === 'string' && override.url ? override.url.trim() : cfg.url;
    if (!url) return { ok: false, message: '请先填写 Webhook 地址' };
    if (!/^https?:\/\//i.test(url)) return { ok: false, message: 'Webhook 地址必须是 http/https' };
    const timeoutMs = Number(override?.timeoutMs ?? cfg.timeoutMs) || cfg.timeoutMs;
    const eventId = newId('test');
    const body = JSON.stringify({ eventId, event: 'perfi.test', message: 'Perfi Webhook 连接测试', createdAt: nowIso(this.core.now()) });
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Perfi-Event': 'perfi.test', 'X-Perfi-Event-Id': eventId };
    const secret = typeof override?.secret === 'string' && override.secret ? override.secret : this.core.settings.decryptSecret(cfg.secretEnc);
    if (secret) headers['X-Perfi-Signature'] = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
    try {
      const res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return { ok: false, message: `Webhook 响应 ${res.status}` };
      return { ok: true, message: `Webhook 连接成功（HTTP ${res.status}）` };
    } catch (e) {
      return { ok: false, message: `Webhook 请求失败：${e instanceof Error ? e.message : '未知错误'}` };
    }
  }

  listNotifications(userId: string, limit = 50): Record<string, unknown>[] {
    return this.core.db.all(
      'SELECT id, user_id, type, title, body, link, item_id, meeting_id, read_at, created_at FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT ?',
      userId,
      limit,
    );
  }

  unreadCount(userId: string): number {
    return this.core.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL', userId)?.c ?? 0;
  }
}
