import type { Core } from '../core.ts';
import type { SecretBox } from '../lib/crypto.ts';
import { badRequest } from '../lib/errors.ts';
import { isValidTimeZone, nowIso } from '../lib/time.ts';
import { DEFAULT_SHERPA_EMBEDDING_MODEL, DEFAULT_SHERPA_SEGMENTATION_MODEL } from '../providers/voice/defaults.ts';
import { DEFAULT_MINUTES_TEMPLATE } from '../lib/minutes-format.ts';

export const DEFAULT_MINUTES_SYSTEM_PROMPT = [
  '你是 Perfi 的正式公文与会议纪要撰写专家，擅长把会议录音转写稿整理成规范、精炼、可直接印发的机关公文会议纪要。',
  '文风要求：庄重、准确、凝练、条理清晰；去除“嗯、啊、那个、就是说、对吧”等口语赘词与无信息量的客套话；正确使用中文全角标点（如“，”“。”“；”“：”““””），时间与数字编号除外。',
  '严格遵守所选模板的结构骨架、分组方式、条目句式和详略标准；不同领导或不同单位的要求不得张冠李戴，合并同类项但不要遗漏明确的任务、责任部门、时限、数字指标与关键条件。',
  '除非模板明确要求保留第一人称（讲话整理稿），一律用第三人称客观表述（如“会议指出”“会议强调”“XX部牵头”）。',
].join('\n');

export interface MinutesSettings {
  autoGenerate: boolean;
  templateText: string;
  systemPrompt: string;
  aiReviewEnabled: boolean;
}

export interface OrgSettings {
  name: string;
  timezone: string;
}

export interface TextProviderSettings {
  mode: 'mock' | 'openai';
  baseUrl: string;
  model: string;
  apiKeyEnc: string;
}

export interface TranscriptionSettings {
  provider: 'local' | 'api';
  local: {
    engine: 'placeholder' | 'whisper_cpp';
    whisperBin: string;
    whisperModelPath: string;
    diarizationEngine: 'placeholder' | 'sherpa';
    sherpaSegmentationModel: string;
    sherpaEmbeddingModel: string;
    sherpaNumSpeakers: string;
  };
  api: {
    baseUrl: string;
    model: string;
    apiKeyEnc: string;
  };
}

export interface EmailSettings {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  passwordEnc: string;
  from: string;
  timeoutMs: number;
}

export interface WebhookSettings {
  enabled: boolean;
  url: string;
  secretEnc: string;
  timeoutMs: number;
}

export interface ReminderRuleConfig {
  enabled: boolean;
  afterDays: number;
  repeatEveryDays: number;
  target: 'owner' | 'organizer' | 'both';
}

export interface ReminderSettings {
  publishNotifyOwner: boolean;
  dueBeforeDays: number;
  dueToday: boolean;
  overdueAsk: ReminderRuleConfig;
  overdueEscalate: ReminderRuleConfig;
  helpNotifyOrganizer: boolean;
}

export interface VoiceSettings {
  matchThreshold: number;
  uncertainThreshold: number;
  micSampleMinMs: number;
  micSampleMaxMs: number;
  uploadSampleMinMs: number;
  uploadSampleMaxMs: number;
  consistencyThreshold: number;
}

export const DEFAULT_ORG: OrgSettings = { name: '我的组织', timezone: 'Asia/Shanghai' };

export const DEFAULT_TEXT: TextProviderSettings = { mode: 'mock', baseUrl: '', model: '', apiKeyEnc: '' };

const ENV_WHISPER_BIN = process.env.PERFI_WHISPER_BIN ?? '';
const ENV_WHISPER_MODEL = process.env.PERFI_WHISPER_MODEL ?? '';

export const DEFAULT_TRANSCRIPTION: TranscriptionSettings = {
  provider: 'local',
  local: {
    engine: ENV_WHISPER_BIN && ENV_WHISPER_MODEL ? 'whisper_cpp' : 'placeholder',
    whisperBin: ENV_WHISPER_BIN,
    whisperModelPath: ENV_WHISPER_MODEL,
    diarizationEngine: 'sherpa',
    sherpaSegmentationModel: DEFAULT_SHERPA_SEGMENTATION_MODEL,
    sherpaEmbeddingModel: DEFAULT_SHERPA_EMBEDDING_MODEL,
    sherpaNumSpeakers: '-1',
  },
  api: { baseUrl: '', model: 'whisper-1', apiKeyEnc: '' },
};

export const DEFAULT_EMAIL: EmailSettings = {
  enabled: false,
  host: '',
  port: 587,
  secure: false,
  username: '',
  passwordEnc: '',
  from: '',
  timeoutMs: 10000,
};

export const DEFAULT_WEBHOOK: WebhookSettings = { enabled: false, url: '', secretEnc: '', timeoutMs: 5000 };

export const DEFAULT_REMINDERS: ReminderSettings = {
  publishNotifyOwner: true,
  dueBeforeDays: 1,
  dueToday: true,
  overdueAsk: { enabled: true, afterDays: 1, repeatEveryDays: 0, target: 'owner' },
  overdueEscalate: { enabled: true, afterDays: 3, repeatEveryDays: 0, target: 'organizer' },
  helpNotifyOrganizer: true,
};

export const DEFAULT_MINUTES: MinutesSettings = {
  autoGenerate: true,
  templateText: DEFAULT_MINUTES_TEMPLATE,
  systemPrompt: DEFAULT_MINUTES_SYSTEM_PROMPT,
  aiReviewEnabled: true,
};

export const DEFAULT_VOICE: VoiceSettings = {
  matchThreshold: 0.82,
  uncertainThreshold: 0.6,
  micSampleMinMs: 6000,
  micSampleMaxMs: 20000,
  uploadSampleMinMs: 3000,
  uploadSampleMaxMs: 180000,
  consistencyThreshold: 0.75,
};

function mergeDeep<T>(defaults: T, value: unknown): T {
  if (value === null || value === undefined) return defaults;
  if (typeof defaults !== 'object' || defaults === null || Array.isArray(defaults)) {
    return (typeof value === typeof defaults ? (value as T) : defaults);
  }
  const v = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = { ...(defaults as Record<string, unknown>) };
  for (const key of Object.keys(v)) {
    const dv = (defaults as Record<string, unknown>)[key];
    if (dv !== undefined && dv !== null && typeof dv === 'object' && !Array.isArray(dv)) {
      out[key] = mergeDeep(dv, v[key]);
    } else if (dv !== undefined) {
      if (typeof dv === typeof v[key]) out[key] = v[key];
    } else {
      out[key] = v[key];
    }
  }
  return out as T;
}

function clampNumber(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export class SettingsService {
  core: Core;
  box: SecretBox;

  constructor(core: Core) {
    this.core = core;
    this.box = core.secretBox;
  }

  private readRaw<T>(key: string, defaults: T): T {
    const row = this.core.db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
    if (!row) return defaults;
    try {
      return mergeDeep(defaults, JSON.parse(row.value));
    } catch {
      return defaults;
    }
  }

  private writeRaw(key: string, value: unknown, actorId: string | null): void {
    this.core.db.run(
      `INSERT INTO settings(key, value, updated_at, updated_by) VALUES(?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      key,
      JSON.stringify(value),
      nowIso(),
      actorId,
    );
  }

  getOrg(): OrgSettings {
    return this.readRaw('org', DEFAULT_ORG);
  }

  getText(): TextProviderSettings {
    return this.readRaw('text_provider', DEFAULT_TEXT);
  }

  getTranscription(): TranscriptionSettings {
    const tr = this.readRaw('transcription', DEFAULT_TRANSCRIPTION);
    // Migrate the legacy reserved value name to the implemented engine id.
    if ((tr.local.diarizationEngine as string) === 'sherpa_cli') tr.local.diarizationEngine = 'sherpa';
    return tr;
  }

  getEmail(): EmailSettings {
    return this.readRaw('email', DEFAULT_EMAIL);
  }

  getWebhook(): WebhookSettings {
    return this.readRaw('webhook', DEFAULT_WEBHOOK);
  }

  getReminders(): ReminderSettings {
    const r = this.readRaw('reminders', DEFAULT_REMINDERS);
    r.dueBeforeDays = clampNumber(r.dueBeforeDays, 1, 0, 30);
    for (const cfg of [r.overdueAsk, r.overdueEscalate]) {
      cfg.afterDays = clampNumber(cfg.afterDays, 1, 0, 365);
      cfg.repeatEveryDays = clampNumber(cfg.repeatEveryDays, 0, 0, 365);
      if (!['owner', 'organizer', 'both'].includes(cfg.target)) cfg.target = 'owner';
    }
    return r;
  }

  getMinutes(): MinutesSettings {
    const m = this.readRaw('minutes', DEFAULT_MINUTES);
    if (typeof m.templateText !== 'string' || !m.templateText.trim()) m.templateText = DEFAULT_MINUTES_TEMPLATE;
    m.templateText = m.templateText.slice(0, 20000);
    m.autoGenerate = Boolean(m.autoGenerate);
    if (typeof m.systemPrompt !== 'string' || !m.systemPrompt.trim()) m.systemPrompt = DEFAULT_MINUTES_SYSTEM_PROMPT;
    if (typeof m.aiReviewEnabled !== 'boolean') m.aiReviewEnabled = true;
    return m;
  }

  updateMinutes(input: Record<string, unknown>, actorId: string | null): MinutesSettings {
    const cur = this.getMinutes();
    const next: MinutesSettings = { ...cur };
    if (typeof input.autoGenerate === 'boolean') next.autoGenerate = input.autoGenerate;
    if (input.resetDefaultTemplate === true) next.templateText = DEFAULT_MINUTES_TEMPLATE;
    else if (typeof input.templateText === 'string') {
      if (input.templateText.length > 20000) throw badRequest('模板内容过长（最多 20000 字）');
      next.templateText = input.templateText.trim() ? input.templateText : DEFAULT_MINUTES_TEMPLATE;
    }
    if (input.resetSystemPrompt === true) next.systemPrompt = DEFAULT_MINUTES_SYSTEM_PROMPT;
    else if (typeof input.systemPrompt === 'string') {
      if (input.systemPrompt.length > 8000) throw badRequest('系统提示词过长（最多 8000 字）');
      next.systemPrompt = input.systemPrompt.trim() ? input.systemPrompt : DEFAULT_MINUTES_SYSTEM_PROMPT;
    }
    if (typeof input.aiReviewEnabled === 'boolean') next.aiReviewEnabled = input.aiReviewEnabled;
    this.writeRaw('minutes', next, actorId);
    return next;
  }

  getVoice(): VoiceSettings {
    const v = this.readRaw('voice', DEFAULT_VOICE);
    v.matchThreshold = clampNumber(v.matchThreshold, 0.82, 0.3, 0.99);
    v.uncertainThreshold = clampNumber(v.uncertainThreshold, 0.6, 0.1, 0.95);
    v.micSampleMinMs = clampNumber(v.micSampleMinMs, 6000, 1000, 60000);
    v.micSampleMaxMs = clampNumber(v.micSampleMaxMs, 20000, 2000, 120000);
    v.uploadSampleMinMs = clampNumber(v.uploadSampleMinMs, 3000, 500, 60000);
    v.uploadSampleMaxMs = clampNumber(v.uploadSampleMaxMs, 180000, 2000, 600000);
    v.consistencyThreshold = clampNumber(v.consistencyThreshold, 0.75, 0.3, 0.99);
    return v;
  }

  decryptSecret(enc: string): string {
    if (!enc) return '';
    try {
      return this.box.decrypt(enc);
    } catch {
      return '';
    }
  }

  encryptSecret(plain: string): string {
    return plain ? this.box.encrypt(plain) : '';
  }

  /** Masked settings for admin UI. Secrets are never returned. */
  publicSettings(): Record<string, unknown> {
    const org = this.getOrg();
    const text = this.getText();
    const tr = this.getTranscription();
    const email = this.getEmail();
    const webhook = this.getWebhook();
    const reminders = this.getReminders();
    const voice = this.getVoice();
    return {
      org,
      textProvider: {
        mode: text.mode,
        baseUrl: text.baseUrl,
        model: text.model,
        apiKeyConfigured: Boolean(text.apiKeyEnc),
      },
      transcription: {
        provider: tr.provider,
        local: { ...tr.local },
        api: {
          baseUrl: tr.api.baseUrl,
          model: tr.api.model,
          apiKeyConfigured: Boolean(tr.api.apiKeyEnc),
        },
      },
      email: {
        enabled: email.enabled,
        host: email.host,
        port: email.port,
        secure: email.secure,
        username: email.username,
        from: email.from,
        timeoutMs: email.timeoutMs,
        passwordConfigured: Boolean(email.passwordEnc),
      },
      webhook: {
        enabled: webhook.enabled,
        url: webhook.url,
        timeoutMs: webhook.timeoutMs,
        secretConfigured: Boolean(webhook.secretEnc),
      },
      reminders,
      voice,
      minutes: { ...this.getMinutes(), defaultSystemPrompt: DEFAULT_MINUTES_SYSTEM_PROMPT },
    };
  }

  updateOrg(input: Partial<OrgSettings>, actorId: string | null): OrgSettings {
    const cur = this.getOrg();
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 80) : cur.name;
    const timezone = typeof input.timezone === 'string' && input.timezone.trim() ? input.timezone.trim() : cur.timezone;
    if (!isValidTimeZone(timezone)) throw badRequest('时区无效，请使用例如 Asia/Shanghai 的 IANA 时区名', 'invalid_timezone');
    const next = { name, timezone };
    this.writeRaw('org', next, actorId);
    return next;
  }

  updateText(input: Record<string, unknown>, actorId: string | null): void {
    const cur = this.getText();
    const next: TextProviderSettings = { ...cur };
    if (input.mode === 'mock' || input.mode === 'openai') next.mode = input.mode;
    if (typeof input.baseUrl === 'string') next.baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
    if (typeof input.model === 'string') next.model = input.model.trim();
    if (typeof input.apiKey === 'string' && input.apiKey.trim()) next.apiKeyEnc = this.encryptSecret(input.apiKey.trim());
    if (input.clearApiKey === true) next.apiKeyEnc = '';
    if (next.mode === 'openai' && (!next.baseUrl || !next.model)) throw badRequest('OpenAI 兼容模式需要填写 Base URL 和模型名');
    this.writeRaw('text_provider', next, actorId);
  }

  updateTranscription(input: Record<string, unknown>, actorId: string | null): void {
    const cur = this.getTranscription();
    const next: TranscriptionSettings = {
      provider: cur.provider,
      local: { ...cur.local },
      api: { ...cur.api },
    };
    if (input.provider === 'local' || input.provider === 'api') next.provider = input.provider;
    const local = input.local as Record<string, unknown> | undefined;
    if (local && typeof local === 'object') {
      if (local.engine === 'placeholder' || local.engine === 'whisper_cpp') next.local.engine = local.engine;
      if (local.diarizationEngine === 'placeholder') next.local.diarizationEngine = 'placeholder';
      else if (local.diarizationEngine === 'sherpa' || local.diarizationEngine === 'sherpa_cli') next.local.diarizationEngine = 'sherpa';
      for (const k of ['whisperBin', 'whisperModelPath', 'sherpaSegmentationModel', 'sherpaEmbeddingModel', 'sherpaNumSpeakers'] as const) {
        if (typeof local[k] === 'string') next.local[k] = (local[k] as string).trim();
      }
    }
    const api = input.api as Record<string, unknown> | undefined;
    if (api && typeof api === 'object') {
      if (typeof api.baseUrl === 'string') next.api.baseUrl = api.baseUrl.trim().replace(/\/+$/, '');
      if (typeof api.model === 'string') next.api.model = api.model.trim();
      if (typeof api.apiKey === 'string' && api.apiKey.trim()) next.api.apiKeyEnc = this.encryptSecret(api.apiKey.trim());
      if (api.clearApiKey === true) next.api.apiKeyEnc = '';
    }
    this.writeRaw('transcription', next, actorId);
  }

  updateEmail(input: Record<string, unknown>, actorId: string | null): void {
    const cur = this.getEmail();
    const next: EmailSettings = { ...cur };
    if (typeof input.enabled === 'boolean') next.enabled = input.enabled;
    if (typeof input.host === 'string') next.host = input.host.trim();
    if (input.port !== undefined) next.port = clampNumber(input.port, 587, 1, 65535);
    if (typeof input.secure === 'boolean') next.secure = input.secure;
    if (typeof input.username === 'string') next.username = input.username.trim();
    if (typeof input.from === 'string') next.from = input.from.trim();
    if (typeof input.password === 'string' && input.password) next.passwordEnc = this.encryptSecret(input.password);
    if (input.clearPassword === true) next.passwordEnc = '';
    if (input.timeoutMs !== undefined) next.timeoutMs = clampNumber(input.timeoutMs, 10000, 1000, 60000);
    this.writeRaw('email', next, actorId);
  }

  updateWebhook(input: Record<string, unknown>, actorId: string | null): void {
    const cur = this.getWebhook();
    const next: WebhookSettings = { ...cur };
    if (typeof input.enabled === 'boolean') next.enabled = input.enabled;
    if (typeof input.url === 'string') next.url = input.url.trim();
    if (typeof input.secret === 'string' && input.secret) next.secretEnc = this.encryptSecret(input.secret);
    if (input.clearSecret === true) next.secretEnc = '';
    if (input.timeoutMs !== undefined) next.timeoutMs = clampNumber(input.timeoutMs, 5000, 500, 30000);
    this.writeRaw('webhook', next, actorId);
  }

  updateReminders(input: Record<string, unknown>, actorId: string | null): ReminderSettings {
    const cur = this.getReminders();
    const next: ReminderSettings = {
      publishNotifyOwner: typeof input.publishNotifyOwner === 'boolean' ? input.publishNotifyOwner : cur.publishNotifyOwner,
      dueBeforeDays: clampNumber(input.dueBeforeDays ?? cur.dueBeforeDays, cur.dueBeforeDays, 0, 30),
      dueToday: typeof input.dueToday === 'boolean' ? input.dueToday : cur.dueToday,
      overdueAsk: { ...cur.overdueAsk },
      overdueEscalate: { ...cur.overdueEscalate },
      helpNotifyOrganizer: typeof input.helpNotifyOrganizer === 'boolean' ? input.helpNotifyOrganizer : cur.helpNotifyOrganizer,
    };
    for (const key of ['overdueAsk', 'overdueEscalate'] as const) {
      const src = input[key] as Record<string, unknown> | undefined;
      if (src && typeof src === 'object') {
        if (typeof src.enabled === 'boolean') next[key].enabled = src.enabled;
        next[key].afterDays = clampNumber(src.afterDays ?? next[key].afterDays, next[key].afterDays, 0, 365);
        next[key].repeatEveryDays = clampNumber(src.repeatEveryDays ?? next[key].repeatEveryDays, next[key].repeatEveryDays, 0, 365);
        if (src.target === 'owner' || src.target === 'organizer' || src.target === 'both') next[key].target = src.target;
      }
    }
    this.writeRaw('reminders', next, actorId);
    return next;
  }

  updateVoice(input: Record<string, unknown>, actorId: string | null): VoiceSettings {
    const cur = this.getVoice();
    const next: VoiceSettings = { ...cur };
    if (input.matchThreshold !== undefined) next.matchThreshold = clampNumber(input.matchThreshold, cur.matchThreshold, 0.3, 0.99);
    if (input.uncertainThreshold !== undefined) next.uncertainThreshold = clampNumber(input.uncertainThreshold, cur.uncertainThreshold, 0.1, 0.95);
    if (input.consistencyThreshold !== undefined) next.consistencyThreshold = clampNumber(input.consistencyThreshold, cur.consistencyThreshold, 0.3, 0.99);
    if (input.micSampleMinMs !== undefined) next.micSampleMinMs = clampNumber(input.micSampleMinMs, cur.micSampleMinMs, 1000, 60000);
    if (input.micSampleMaxMs !== undefined) next.micSampleMaxMs = clampNumber(input.micSampleMaxMs, cur.micSampleMaxMs, 2000, 120000);
    if (input.uploadSampleMinMs !== undefined) next.uploadSampleMinMs = clampNumber(input.uploadSampleMinMs, cur.uploadSampleMinMs, 500, 60000);
    if (input.uploadSampleMaxMs !== undefined) next.uploadSampleMaxMs = clampNumber(input.uploadSampleMaxMs, cur.uploadSampleMaxMs, 2000, 600000);
    this.writeRaw('voice', next, actorId);
    return next;
  }
}
