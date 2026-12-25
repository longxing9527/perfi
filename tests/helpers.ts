import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { createPerfiApp } from '../server/src/app.ts';
import type { PerfiApp } from '../server/src/app.ts';
import { loadConfig } from '../server/src/config.ts';
import type { AppConfig } from '../server/src/config.ts';
import { encodeWav } from '../server/src/lib/audio.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..');
export const TMP_ROOT = path.join(ROOT, 'tmp', 'tests');
fs.mkdirSync(TMP_ROOT, { recursive: true });
process.env.PERFI_TMP_DIR = TMP_ROOT;

/** 固定测试时钟：2026-03-10 10:00（Asia/Shanghai），使相对日期与提醒日期可确定。 */
export const FIXED_NOW = new Date('2026-03-10T02:00:00.000Z');

export interface MutableClock {
  current: Date;
}

export function makeClock(initial: Date = FIXED_NOW): MutableClock {
  return { current: new Date(initial.getTime()) };
}

export function advanceClock(clock: MutableClock, deltaMs: number): void {
  clock.current = new Date(clock.current.getTime() + deltaMs);
}

export function makeTempDir(prefix = 'case-'): string {
  return fs.mkdtempSync(path.join(TMP_ROOT, prefix));
}

export function removeDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

export interface ApiResult {
  status: number;
  json: any;
  text: string;
  buffer: Buffer;
  headers: Headers;
}

export class Client {
  baseUrl: string;
  cookie: string;

  constructor(baseUrl: string, cookie = '') {
    this.baseUrl = baseUrl;
    this.cookie = cookie;
  }

  async request(
    method: string,
    urlPath: string,
    body?: unknown,
    opts: { form?: FormData } = {},
  ): Promise<ApiResult> {
    const headers: Record<string, string> = {};
    if (this.cookie) headers.Cookie = this.cookie;
    let payload: BodyInit | undefined;
    if (opts.form) {
      payload = opts.form;
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${this.baseUrl}${urlPath}`, { method, headers, body: payload });
    const setCookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie') as string] : []);
    for (const sc of setCookies) {
      const m = /perfi_session=([^;]*)/.exec(sc);
      if (m) this.cookie = m[1] ? `perfi_session=${m[1]}` : '';
    }
    const ab = await res.arrayBuffer();
    const buffer = Buffer.from(ab);
    const text = buffer.toString('utf8');
    let json: any = null;
    if ((res.headers.get('content-type') ?? '').includes('application/json')) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: res.status, json, text, buffer, headers: res.headers };
  }

  get(p: string): Promise<ApiResult> { return this.request('GET', p); }
  post(p: string, body: unknown = {}): Promise<ApiResult> { return this.request('POST', p, body); }
  patch(p: string, body: unknown = {}): Promise<ApiResult> { return this.request('PATCH', p, body); }
  put(p: string, body: unknown = {}): Promise<ApiResult> { return this.request('PUT', p, body); }
  del(p: string): Promise<ApiResult> { return this.request('DELETE', p); }
  postForm(p: string, form: FormData): Promise<ApiResult> { return this.request('POST', p, undefined, { form }); }
}

export function ok(res: ApiResult): any {
  assert.ok(res.status >= 200 && res.status < 300, `期望成功，实际 HTTP ${res.status}：${res.text.slice(0, 400)}`);
  return res.json;
}

export function expectStatus(res: ApiResult, status: number): any {
  assert.equal(res.status, status, `期望 HTTP ${status}，实际 ${res.status}：${res.text.slice(0, 400)}`);
  return res.json;
}

export class TestServer {
  app: PerfiApp;
  httpServer: http.Server | null = null;
  baseUrl = '';
  dataDir: string;
  config: AppConfig;
  closed = false;

  constructor(app: PerfiApp, dataDir: string, config: AppConfig) {
    this.app = app;
    this.dataDir = dataDir;
    this.config = config;
  }

  async listen(): Promise<void> {
    const server = await this.app.listen(0, '127.0.0.1');
    this.httpServer = server;
    const addr = server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.app.close();
    } catch {
      // ignore
    }
    const server = this.httpServer;
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    this.httpServer = null;
  }

  client(): Client {
    return new Client(this.baseUrl);
  }

  drain(rounds = 12): Promise<void> {
    return this.app.core.worker.drainJobs(rounds);
  }
}

export async function startServer(opts: {
  dataDir?: string;
  overrides?: Partial<AppConfig>;
  env?: NodeJS.ProcessEnv;
  clock?: MutableClock;
} = {}): Promise<TestServer> {
  const dataDir = opts.dataDir ?? makeTempDir();
  const clock = opts.clock ?? makeClock();
  const overrides: Partial<AppConfig> = {
    dataDir,
    host: '127.0.0.1',
    port: 0,
    autoWorker: false,
    sessionTtlDays: 365,
    retryDelayMs: 0,
    acceptanceRetryDelayMs: 0,
    providerTimeoutMs: 4000,
    now: () => new Date(clock.current.getTime()),
    ...opts.overrides,
  };
  // Deterministic tests use the placeholder DSP voice engine unless a test explicitly opts into sherpa.
  const config = loadConfig({ ...process.env, PERFI_VOICE_ENGINE: 'placeholder', ...(opts.env ?? {}) }, overrides);
  const app = createPerfiApp(config);
  const ts = new TestServer(app, dataDir, config);
  await ts.listen();
  return ts;
}

export interface Member {
  id: string;
  username: string;
  displayName: string;
  password: string;
  email: string;
  client: Client;
}

export interface Fixture {
  server: TestServer;
  admin: Client;
  adminUser: Member;
  members: Record<string, Member>;
  dataDir: string;
  clock: MutableClock;
}

export interface UserSpec {
  username: string;
  displayName: string;
  email?: string;
  password?: string;
}

export const DEFAULT_USERS: UserSpec[] = [
  { username: 'lilei', displayName: '李雷' },
  { username: 'hanmeimei', displayName: '韩梅梅' },
  { username: 'wangwu', displayName: '王五' },
];

export async function addMember(admin: Client, server: TestServer, spec: UserSpec): Promise<Member> {
  const password = spec.password ?? 'member-pass-123';
  const email = spec.email ?? `${spec.username}@example.com`;
  const created = ok(await admin.post('/api/admin/users', {
    username: spec.username,
    password,
    displayName: spec.displayName,
    email,
  }));
  const client = server.client();
  ok(await client.post('/api/auth/login', { username: spec.username, password }));
  return { id: created.user.id, username: spec.username, displayName: spec.displayName, password, email, client };
}

export async function bootstrap(opts: {
  users?: UserSpec[];
  dataDir?: string;
  overrides?: Partial<AppConfig>;
  initOrg?: { orgName: string; timezone: string };
  clock?: MutableClock;
} = {}): Promise<Fixture> {
  const clock = opts.clock ?? makeClock();
  const server = await startServer({ dataDir: opts.dataDir, overrides: opts.overrides, clock });
  const adminClient = server.client();
  const adminPassword = 'admin-pass-123';
  const setupRes = await adminClient.post('/api/setup', {
    orgName: opts.initOrg?.orgName ?? '星海科技',
    timezone: opts.initOrg?.timezone ?? 'Asia/Shanghai',
    username: 'zhangmin',
    password: adminPassword,
    displayName: '张敏',
  });
  if (setupRes.status !== 201) {
    await server.close();
    throw new Error(`初始化失败：${setupRes.status} ${setupRes.text}`);
  }
  const setup = setupRes.json;
  const adminUser: Member = {
    id: setup.user.id,
    username: 'zhangmin',
    displayName: '张敏',
    password: adminPassword,
    email: 'zhangmin@example.com',
    client: adminClient,
  };
  const members: Record<string, Member> = { 张敏: adminUser };
  for (const spec of opts.users ?? DEFAULT_USERS) {
    const m = await addMember(adminClient, server, spec);
    members[m.displayName] = m;
  }
  return { server, admin: adminClient, adminUser, members, dataDir: server.dataDir, clock };
}

export interface MeetingInfo {
  id: string;
  title: string;
  organizer_id: string;
}

export async function createMeeting(
  client: Client,
  input: { title: string; startedAt?: string; participantIds?: string[]; seriesId?: string; teamId?: string; agendas?: { title: string; content?: string }[] },
): Promise<MeetingInfo> {
  return ok(await client.post('/api/meetings', {
    title: input.title,
    startedAt: input.startedAt ?? FIXED_NOW.toISOString(),
    participantIds: input.participantIds ?? [],
    seriesId: input.seriesId ?? null,
    teamId: input.teamId ?? null,
    agendas: input.agendas ?? [],
  })).meeting;
}

export function fileForm(field: string, filename: string, content: string | Buffer, type = 'application/octet-stream'): FormData {
  const form = new FormData();
  const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  form.append(field, new Blob([new Uint8Array(data)], { type }), filename);
  return form;
}

export async function uploadMinutes(client: Client, meetingId: string, filename: string, content: string): Promise<any> {
  const form = fileForm('file', filename, content, filename.endsWith('.txt') ? 'text/plain' : 'application/octet-stream');
  return ok(await client.postForm(`/api/meetings/${meetingId}/materials/minutes`, form)).material;
}

export async function uploadAudio(client: Client, meetingId: string, filename: string, content: Buffer): Promise<any> {
  const form = fileForm('file', filename, content, 'audio/wav');
  return ok(await client.postForm(`/api/meetings/${meetingId}/materials/audio`, form)).material;
}

export async function submitEvidence(
  client: Client,
  itemId: string,
  note: string,
  files: { name: string; content: string | Buffer; type?: string }[] = [],
): Promise<any> {
  const form = new FormData();
  form.append('note', note);
  for (const f of files) {
    const data = typeof f.content === 'string' ? Buffer.from(f.content, 'utf8') : f.content;
    form.append('files[]', new Blob([new Uint8Array(data)], { type: f.type ?? 'application/octet-stream' }), f.name);
  }
  return ok(await client.postForm(`/api/items/${itemId}/submit`, form));
}

export async function uploadVoiceSample(client: Client, enrollmentId: string, filename: string, content: Buffer): Promise<any> {
  const form = fileForm('file', filename, content, 'audio/wav');
  return ok(await client.postForm(`/api/me/voiceprint/enrollments/${enrollmentId}/samples`, form)).enrollment;
}

export async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 3000, intervalMs = 25): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('等待条件超时');
}

// ---------------- audio helpers ----------------

export function sineSamples(freqHz: number, durationMs: number, sampleRate = 16000, amplitude = 0.35): Float32Array {
  const n = Math.round((durationMs / 1000) * sampleRate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const fade = Math.min(1, i / 160, (n - 1 - i) / 160);
    out[i] = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude * fade;
  }
  return out;
}

export function silenceSamples(durationMs: number, sampleRate = 16000): Float32Array {
  return new Float32Array(Math.round((durationMs / 1000) * sampleRate));
}

export function concatSamples(...parts: Float32Array[]): Float32Array {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Float32Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** 单频纯音 WAV：占位引擎会识别为单人语音。 */
export function toneWav(freqHz: number, durationMs: number, amplitude = 0.35): Buffer {
  return encodeWav(sineSamples(freqHz, durationMs, 16000, amplitude), 16000);
}

/** 双频叠加 WAV：占位引擎会识别为多人重叠（非 solo）。 */
export function mixedWav(freqA: number, freqB: number, durationMs: number): Buffer {
  const a = sineSamples(freqA, durationMs, 16000, 0.25);
  const b = sineSamples(freqB, durationMs, 16000, 0.25);
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = (a[i] ?? 0) + (b[i] ?? 0);
  return encodeWav(out, 16000);
}

/** 两段不同频率、中间静音的双人录音 WAV。 */
export function twoSpeakerWav(freqA = 440, freqB = 880, eachMs = 4000): Buffer {
  return encodeWav(concatSamples(sineSamples(freqA, eachMs), silenceSamples(700), sineSamples(freqB, eachMs)), 16000);
}

// ---------------- OpenAI-compatible mock server ----------------

export interface ChatRequestBody {
  model: string;
  messages: { role: string; content: string }[];
  temperature?: number;
  max_tokens?: number;
}

export interface MockReply {
  status?: number;
  content?: string;
  raw?: string;
  headers?: Record<string, string>;
}

export type OpenAIMockHandler = (body: ChatRequestBody, req: http.IncomingMessage) => MockReply | Promise<MockReply>;

export interface OpenAIMock {
  baseUrl: string;
  requests: { auth: string; body: ChatRequestBody }[];
  setHandler(h: OpenAIMockHandler): void;
  close(): Promise<void>;
}

export async function startOpenAIMock(initialHandler: OpenAIMockHandler): Promise<OpenAIMock> {
  let handler = initialHandler;
  const requests: { auth: string; body: ChatRequestBody }[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        let body: ChatRequestBody = { model: '', messages: [] };
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          // ignore invalid body
        }
        requests.push({ auth: String(req.headers.authorization ?? ''), body });
        let reply: MockReply = { content: 'OK' };
        try {
          reply = await handler(body, req);
        } catch (e) {
          reply = { status: 500, raw: JSON.stringify({ error: e instanceof Error ? e.message : 'mock error' }) };
        }
        const status = reply.status ?? 200;
        res.statusCode = status;
        for (const [k, v] of Object.entries(reply.headers ?? {})) res.setHeader(k, v);
        if (reply.raw !== undefined) {
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end(reply.raw);
        } else if (status >= 400) {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: { message: reply.content ?? 'mock failure' } }));
        } else {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply.content ?? '' } }] }));
        }
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    setHandler(h: OpenAIMockHandler) { handler = h; },
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function chatReplyContent(body: ChatRequestBody): string {
  return body.messages[body.messages.length - 1]?.content ?? '';
}

export function parseOpenAIUserInput(body: ChatRequestBody): any {
  const last = chatReplyContent(body);
  try {
    return JSON.parse(last);
  } catch {
    return null;
  }
}

// ---------------- Webhook receiver ----------------

export interface WebhookEvent {
  headers: http.IncomingHttpHeaders;
  raw: string;
  json: any;
}

export interface WebhookReceiver {
  url: string;
  events: WebhookEvent[];
  setResponder(fn: (event: WebhookEvent, index: number) => number): void;
  close(): Promise<void>;
}

export async function startWebhookReceiver(initialStatus = 200): Promise<WebhookReceiver> {
  let status = initialStatus;
  let responder: ((event: WebhookEvent, index: number) => number) | null = null;
  const events: WebhookEvent[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let json: any = null;
      try {
        json = JSON.parse(raw);
      } catch {
        json = null;
      }
      const ev: WebhookEvent = { headers: req.headers, raw, json };
      events.push(ev);
      res.statusCode = responder ? responder(ev, events.length - 1) : status;
      res.end(res.statusCode >= 400 ? 'rejected' : 'ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/hook`,
    events,
    setResponder(fn) { responder = fn; status = 200; },
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function verifyWebhookSignature(secret: string, raw: string, header: string | string[] | undefined): boolean {
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
  const actual = Array.isArray(header) ? header[0] : header;
  return actual === expected;
}
