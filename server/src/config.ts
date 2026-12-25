import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface AppConfig {
  host: string;
  port: number;
  dataDir: string;
  webDir: string;
  masterKeyPath: string;
  sessionTtlDays: number;
  maxUploadBytes: number;
  maxEvidenceBytes: number;
  providerTimeoutMs: number;
  jobPollMs: number;
  schedulerPollMs: number;
  retryDelayMs: number;
  acceptanceRetryDelayMs: number;
  acceptanceMaxAttempts: number;
  transcribeMaxAttempts: number;
  extractMaxAttempts: number;
  autoWorker: boolean;
  backupDir: string;
  ffmpegPath: string | null;
  /** Optional override for the speaker diarization engine (PERFI_VOICE_ENGINE=placeholder|sherpa). */
  voiceEngine: 'placeholder' | 'sherpa' | null;
  now?: () => Date;
}

function findWebDir(): string {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const candidates = [
    path.resolve(process.cwd(), 'web/dist'),
    path.resolve(here, '../../../web/dist'),
    path.resolve(here, '../../web/dist'),
    path.resolve(process.cwd(), 'dist/web'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'index.html'))) return c;
  }
  return candidates[0];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<AppConfig> = {}): AppConfig {
  const dataDir = path.resolve(overrides.dataDir ?? env.PERFI_DATA_DIR ?? path.join(process.cwd(), 'data'));
  const num = (v: string | undefined, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const base: AppConfig = {
    host: env.PERFI_HOST ?? '127.0.0.1',
    port: num(env.PERFI_PORT, 8787),
    dataDir,
    webDir: env.PERFI_WEB_DIR ? path.resolve(env.PERFI_WEB_DIR) : findWebDir(),
    masterKeyPath: env.PERFI_MASTER_KEY_PATH ? path.resolve(env.PERFI_MASTER_KEY_PATH) : path.join(dataDir, 'master.secret'),
    sessionTtlDays: num(env.PERFI_SESSION_TTL_DAYS, 7),
    maxUploadBytes: num(env.PERFI_MAX_UPLOAD_MB, 100) * 1024 * 1024,
    maxEvidenceBytes: num(env.PERFI_MAX_EVIDENCE_MB, 20) * 1024 * 1024,
    providerTimeoutMs: num(env.PERFI_PROVIDER_TIMEOUT_MS, 30000),
    jobPollMs: num(env.PERFI_JOB_POLL_MS, 1000),
    schedulerPollMs: num(env.PERFI_SCHEDULER_POLL_MS, 15000),
    retryDelayMs: num(env.PERFI_RETRY_DELAY_MS, 5000),
    acceptanceRetryDelayMs: num(env.PERFI_ACCEPTANCE_RETRY_DELAY_MS, 15000),
    acceptanceMaxAttempts: num(env.PERFI_ACCEPTANCE_MAX_ATTEMPTS, 3),
    transcribeMaxAttempts: num(env.PERFI_TRANSCRIBE_MAX_ATTEMPTS, 3),
    extractMaxAttempts: num(env.PERFI_EXTRACT_MAX_ATTEMPTS, 2),
    autoWorker: env.PERFI_AUTO_WORKER !== '0',
    backupDir: path.join(dataDir, 'backups'),
    ffmpegPath: env.PERFI_FFMPEG_PATH ?? null,
    voiceEngine: env.PERFI_VOICE_ENGINE === 'placeholder' || env.PERFI_VOICE_ENGINE === 'sherpa' ? env.PERFI_VOICE_ENGINE : null,
  };
  const cfg = { ...base, ...overrides };
  cfg.dataDir = path.resolve(cfg.dataDir);
  cfg.backupDir = overrides.backupDir ?? path.join(cfg.dataDir, 'backups');
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.mkdirSync(cfg.backupDir, { recursive: true });
  return cfg;
}
