import type { Core } from '../core.ts';
import { parseJson } from '../db/database.ts';
import { ProviderError } from '../lib/errors.ts';
import type { JobRow } from './rows.ts';

export class Worker {
  core: Core;
  private jobTimer: NodeJS.Timeout | null = null;
  private schedulerTimer: NodeJS.Timeout | null = null;
  private jobsRunning = false;
  private schedulerRunning = false;
  private stopped = false;

  constructor(core: Core) {
    this.core = core;
  }

  start(): void {
    this.core.jobs.recover();
    if (!this.core.config.autoWorker) return;
    this.stopped = false;
    this.jobTimer = setInterval(() => {
      void this.runJobsOnce();
    }, this.core.config.jobPollMs);
    this.jobTimer.unref?.();
    this.schedulerTimer = setInterval(() => {
      void this.runSchedulerOnce();
    }, this.core.config.schedulerPollMs);
    this.schedulerTimer.unref?.();
    void this.runJobsOnce();
    void this.runSchedulerOnce();
  }

  stop(): void {
    this.stopped = true;
    if (this.jobTimer) clearInterval(this.jobTimer);
    if (this.schedulerTimer) clearInterval(this.schedulerTimer);
    this.jobTimer = null;
    this.schedulerTimer = null;
  }

  async runJobsOnce(): Promise<void> {
    if (this.jobsRunning) return;
    this.jobsRunning = true;
    try {
      const jobs = this.core.jobs.claimDue(5);
      for (const job of jobs) {
        await this.processJob(job);
      }
      await this.core.notifications.dispatchPending();
    } catch (e) {
      console.error('[perfi] runJobsOnce error:', e instanceof Error ? e.message : e);
    } finally {
      this.jobsRunning = false;
    }
  }

  async runSchedulerOnce(): Promise<void> {
    if (this.schedulerRunning) return;
    this.schedulerRunning = true;
    try {
      await this.core.reminders.tick();
      await this.core.notifications.dispatchPending();
    } catch (e) {
      console.error('[perfi] runSchedulerOnce error:', e instanceof Error ? e.message : e);
    } finally {
      this.schedulerRunning = false;
    }
  }

  /** Test helper: drain due jobs for up to maxRounds rounds. */
  async drainJobs(maxRounds = 10): Promise<void> {
    for (let i = 0; i < maxRounds; i++) {
      const due = this.core.db.get<{ c: number }>(
        "SELECT COUNT(*) AS c FROM background_jobs WHERE status = 'pending' AND run_after <= ?",
        this.core.now().toISOString(),
      )?.c ?? 0;
      if (due === 0) break;
      await this.runJobsOnce();
    }
    await this.core.notifications.dispatchPending();
  }

  private markMaterialFailure(materialId: string, message: string, final: boolean): void {
    this.core.db.run(
      'UPDATE materials SET status = ?, error_message = ?, updated_at = ? WHERE id = ?',
      final ? 'failed' : 'retrying',
      message.slice(0, 500),
      this.core.now().toISOString(),
      materialId,
    );
  }

  private async processJob(job: JobRow): Promise<void> {
    const payload = parseJson<Record<string, unknown>>(job.payload, {});
    try {
      if (job.type === 'extract') {
        const runId = String(payload.runId ?? '');
        await this.core.extraction.runExtraction(runId, job.attempts);
        this.core.jobs.markDone(job.id);
      } else if (job.type === 'transcribe') {
        await this.core.transcription.runJob(job);
        this.core.jobs.markDone(job.id);
      } else if (job.type === 'acceptance') {
        const submissionId = String(payload.submissionId ?? '');
        await this.core.acceptance.runAcceptance(submissionId);
        this.core.jobs.markDone(job.id);
      } else if (job.type === 'minutes') {
        const done = await this.core.minutes.runJob(job);
        if (done) this.core.jobs.markDone(job.id);
      } else {
        this.core.jobs.markDone(job.id);
      }
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      const message = err.message || '任务执行失败';
      const nonRetryableConfig = e instanceof ProviderError && e.kind === 'config';
      if (job.type === 'extract') {
        const runId = String(payload.runId ?? '');
        const final = job.attempts >= job.max_attempts || nonRetryableConfig;
        this.core.extraction.markRunAttemptError(runId, message, final);
        if (final) this.core.jobs.markFailed(job.id, message);
        else this.core.jobs.scheduleRetry(job, message, this.core.config.retryDelayMs);
      } else if (job.type === 'transcribe') {
        const materialId = String(payload.materialId ?? '');
        const final = job.attempts >= job.max_attempts || nonRetryableConfig;
        this.markMaterialFailure(materialId, message, final);
        if (final) {
          this.core.jobs.markFailed(job.id, message);
          this.core.audit(null, 'material.transcribe_failed', 'material', materialId, { provider: payload.provider, error: message.slice(0, 200) });
        } else {
          this.core.jobs.scheduleRetry(job, message, this.core.config.retryDelayMs);
        }
      } else if (job.type === 'acceptance') {
        const submissionId = String(payload.submissionId ?? '');
        this.core.acceptance.recordAttemptFailure(submissionId, job.attempts, message);
        const final = job.attempts >= job.max_attempts;
        if (final) {
          this.core.jobs.markFailed(job.id, message);
          this.core.acceptance.failToReview(submissionId, message, job.attempts);
        } else {
          this.core.jobs.scheduleRetry(job, message, this.core.config.acceptanceRetryDelayMs);
        }
      } else if (job.type === 'minutes') {
        const meetingId = String(payload.meetingId ?? '');
        const requestId = String(payload.requestId ?? '');
        const final = job.attempts >= job.max_attempts || nonRetryableConfig;
        this.core.minutes.markAttemptError(meetingId, requestId, message, final);
        if (final) {
          this.core.jobs.markFailed(job.id, message);
          this.core.audit(null, 'minutes.generate_failed', 'meeting', meetingId, { error: message.slice(0, 200) });
        } else {
          this.core.jobs.scheduleRetry(job, message, this.core.config.retryDelayMs);
        }
      } else {
        this.core.jobs.markFailed(job.id, message);
      }
    }
  }
}

void Worker;
