import type { Core } from '../core.ts';
import { parseJson } from '../db/database.ts';
import { newId } from '../lib/ids.ts';
import { nowIso } from '../lib/time.ts';
import type { JobRow } from './rows.ts';

export type JobType = 'transcribe' | 'extract' | 'acceptance' | 'minutes';

export class JobsService {
  core: Core;

  constructor(core: Core) {
    this.core = core;
  }

  enqueue(
    type: JobType,
    payload: Record<string, unknown>,
    opts: { dedupeKey?: string; maxAttempts?: number; delayMs?: number } = {},
  ): string {
    const now = this.core.now();
    const id = newId('job');
    const maxAttempts = opts.maxAttempts ?? (type === 'acceptance' ? this.core.config.acceptanceMaxAttempts : type === 'transcribe' ? this.core.config.transcribeMaxAttempts : this.core.config.extractMaxAttempts);
    const runAfter = new Date(now.getTime() + (opts.delayMs ?? 0)).toISOString();
    if (opts.dedupeKey) {
      const existing = this.core.db.get<{ id: string }>('SELECT id FROM background_jobs WHERE dedupe_key = ?', opts.dedupeKey);
      if (existing) return existing.id;
    }
    this.core.db.run(
      `INSERT INTO background_jobs(id, type, payload, dedupe_key, status, attempts, max_attempts, run_after, created_at, updated_at)
       VALUES(?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
      id,
      type,
      JSON.stringify(payload),
      opts.dedupeKey ?? null,
      maxAttempts,
      runAfter,
      now.toISOString(),
      now.toISOString(),
    );
    return id;
  }

  recover(): void {
    const now = nowIso(this.core.now());
    this.core.db.run("UPDATE background_jobs SET status = 'pending', locked_at = NULL, run_after = ?, updated_at = ? WHERE status = 'running'", now, now);
  }

  claimDue(limit = 5): JobRow[] {
    const now = nowIso(this.core.now());
    const rows = this.core.db.all<JobRow>(
      "SELECT * FROM background_jobs WHERE status = 'pending' AND run_after <= ? ORDER BY run_after ASC, created_at ASC LIMIT ?",
      now,
      limit,
    );
    const claimed: JobRow[] = [];
    for (const row of rows) {
      const res = this.core.db.run(
        "UPDATE background_jobs SET status = 'running', attempts = attempts + 1, locked_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
        now,
        now,
        row.id,
      );
      if (res.changes > 0) claimed.push({ ...row, status: 'running', attempts: row.attempts + 1, locked_at: now });
    }
    return claimed;
  }

  markDone(id: string): void {
    this.core.db.run("UPDATE background_jobs SET status = 'done', locked_at = NULL, updated_at = ? WHERE id = ?", nowIso(this.core.now()), id);
  }

  /** Schedule retry if attempts remain. Returns true if exhausted (job marked failed). */
  retryOrFail(job: JobRow, errorMessage: string, delayMs: number): boolean {
    const now = this.core.now();
    if (job.attempts >= job.max_attempts) {
      this.core.db.run(
        "UPDATE background_jobs SET status = 'failed', last_error = ?, locked_at = NULL, updated_at = ? WHERE id = ?",
        errorMessage.slice(0, 500),
        now.toISOString(),
        job.id,
      );
      return true;
    }
    const runAfter = new Date(now.getTime() + delayMs).toISOString();
    this.core.db.run(
      "UPDATE background_jobs SET status = 'pending', last_error = ?, locked_at = NULL, run_after = ?, updated_at = ? WHERE id = ?",
      errorMessage.slice(0, 500),
      runAfter,
      now.toISOString(),
      job.id,
    );
    return false;
  }

  cancel(id: string, reason = '已取消'): void {
    this.core.db.run("UPDATE background_jobs SET status = 'cancelled', last_error = ?, updated_at = ? WHERE id = ?", reason, nowIso(this.core.now()), id);
  }

  markFailed(id: string, errorMessage: string): void {
    this.core.db.run(
      "UPDATE background_jobs SET status = 'failed', last_error = ?, locked_at = NULL, updated_at = ? WHERE id = ?",
      errorMessage.slice(0, 500),
      nowIso(this.core.now()),
      id,
    );
  }

  scheduleRetry(job: JobRow, errorMessage: string, delayMs: number): void {
    const now = this.core.now();
    const runAfter = new Date(now.getTime() + delayMs).toISOString();
    this.core.db.run(
      "UPDATE background_jobs SET status = 'pending', last_error = ?, locked_at = NULL, run_after = ?, updated_at = ? WHERE id = ?",
      errorMessage.slice(0, 500),
      runAfter,
      now.toISOString(),
      job.id,
    );
  }

  pendingCount(type?: JobType): number {
    const row = type
      ? this.core.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM background_jobs WHERE type = ? AND status IN ('pending','running')", type)
      : this.core.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM background_jobs WHERE status IN ('pending','running')");
    return row?.c ?? 0;
  }

  payload(job: JobRow): Record<string, unknown> {
    return parseJson<Record<string, unknown>>(job.payload, {});
  }
}
