import http from 'node:http';
import type { AppConfig } from './config.ts';
import { Core } from './core.ts';
import { verifyPassword } from './lib/crypto.ts';
import { BadFileError } from './lib/fileerrors.ts';
import { AppError, ProviderError, badRequest, forbidden, notFound, unauthorized } from './lib/errors.ts';
import {
  Router,
  parseCookies,
  readJson,
  readMultipart,
  sendFile,
  sendJson,
  serveStatic,
} from './lib/http.ts';
import type { Ctx } from './lib/http.ts';
import { createActiveTextProvider } from './providers/text/index.ts';
import type { TranscriptionProviderOverride } from './providers/transcription/index.ts';
import { describeVoiceEngine } from './providers/voice/index.ts';
import { requireMeetingAccess } from './services/access.ts';
import { buildBoardOverview } from './services/board.ts';
import type { SessionUser } from './services/directory.ts';

const COOKIE = 'perfi_session';

function requireAuth(ctx: Ctx): SessionUser {
  if (!ctx.user) throw unauthorized();
  return ctx.user as SessionUser;
}

function requireAdmin(ctx: Ctx): SessionUser {
  const user = requireAuth(ctx);
  if (!user.isAdmin) throw forbidden('仅管理员可执行该操作');
  return user;
}

function setSessionCookie(ctx: Ctx, token: string, maxAgeSeconds: number): void {
  ctx.setCookie(COOKIE, token, { maxAge: maxAgeSeconds, httpOnly: true, sameSite: 'Lax', path: '/' });
}

export interface PerfiApp {
  core: Core;
  handle: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  listen: (port?: number, host?: string) => Promise<http.Server>;
  close: () => Promise<void>;
}

export function createPerfiApp(config: AppConfig): PerfiApp {
  const core = new Core(config);
  const router = new Router();
  registerRoutes(router, core);

  const handle = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const pathname = url.pathname;
      try {
        if (!pathname.startsWith('/api/')) {
          if (method === 'GET' || method === 'HEAD') {
            const served = serveStatic(req, res, config.webDir, pathname);
            if (served) return;
            if (!res.headersSent) {
              res.statusCode = 404;
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end('<!doctype html><meta charset="utf-8"><title>Perfi</title><body style="font-family:system-ui;padding:40px"><h2>Perfi 前端尚未构建</h2><p>请运行 <code>npm run build:web</code> 后刷新。</p></body>');
              return;
            }
            return;
          }
          sendJson(res, 404, { error: { code: 'not_found', message: '接口不存在' } });
          return;
        }
        const matched = router.match(method, pathname);
        if (!matched) {
          sendJson(res, 404, { error: { code: 'not_found', message: '接口不存在' } });
          return;
        }
        const cookies = parseCookies(req.headers.cookie);
        const token = cookies[COOKIE] ?? '';
        const sessionUser = token ? core.directory.getSessionUser(token) : null;
        const ctx: Ctx = {
          req,
          res,
          params: matched.params,
          query: url.searchParams,
          path: pathname,
          method,
          cookies,
          user: sessionUser ?? undefined,
          setCookie: (name, value, opts = {}) => {
            const parts = [`${name}=${encodeURIComponent(value)}`];
            parts.push(`Path=${opts.path ?? '/'}`);
            if (opts.maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(opts.maxAge))}`);
            if (opts.httpOnly !== false) parts.push('HttpOnly');
            parts.push(`SameSite=${opts.sameSite ?? 'Lax'}`);
            res.appendHeader('Set-Cookie', parts.join('; '));
          },
        };
        await matched.route.handler(ctx);
      } catch (e) {
        if (res.headersSent) {
          try {
            res.end();
          } catch {
            // ignore
          }
          return;
        }
        if (e instanceof AppError) {
          sendJson(res, e.status, { error: { code: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) } });
        } else if (e instanceof ProviderError) {
          sendJson(res, 502, { error: { code: e.kind, message: e.message } });
        } else if (e instanceof BadFileError) {
          sendJson(res, 400, { error: { code: 'invalid_file', message: e.message } });
        } else {
          console.error(`[perfi] ${method} ${pathname} failed:`, e instanceof Error ? e.message : 'unknown error');
          sendJson(res, 500, { error: { code: 'internal_error', message: '服务器内部错误，请稍后重试' } });
        }
      }
    })();
  };

  const listen = (port = config.port, host = config.host): Promise<http.Server> => {
    const server = http.createServer(handle);
    core.worker.start();
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve(server));
    });
  };

  const close = async (): Promise<void> => {
    core.close();
  };

  return { core, handle, listen, close };
}

function registerRoutes(router: Router, core: Core): void {
  // ---------- setup & auth ----------
  router.get('/api/setup/status', (ctx) => {
    const initialized = core.directory.isInitialized();
    sendJson(ctx.res, 200, {
      initialized,
      orgName: initialized ? core.settings.getOrg().name : '我的组织',
      timezone: core.settings.getOrg().timezone,
    });
  });

  router.post('/api/setup', async (ctx) => {
    const body = await readJson<Record<string, unknown>>(ctx.req);
    if (core.directory.isInitialized()) throw new AppError(409, '系统已初始化', 'already_initialized');
    const user = core.directory.setup({
      orgName: typeof body.orgName === 'string' ? body.orgName : undefined,
      timezone: typeof body.timezone === 'string' ? body.timezone : undefined,
      username: String(body.username ?? ''),
      password: String(body.password ?? ''),
      displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
    });
    const session = core.directory.createSession(user.id);
    setSessionCookie(ctx, session.token, core.config.sessionTtlDays * 86400);
    core.audit(user.id, 'setup.complete', 'user', user.id, {});
    sendJson(ctx.res, 201, {
      user: core.directory.toPublicUser(user, true),
      org: core.settings.getOrg(),
    });
  });

  router.post('/api/auth/login', async (ctx) => {
    const body = await readJson<{ username?: string; password?: string }>(ctx.req);
    const user = core.directory.authenticate(String(body.username ?? ''), String(body.password ?? ''));
    if (!user) throw new AppError(401, '账号或密码错误', 'invalid_credentials');
    const session = core.directory.createSession(user.id);
    setSessionCookie(ctx, session.token, core.config.sessionTtlDays * 86400);
    sendJson(ctx.res, 200, { user: core.directory.toPublicUser(user, true), org: core.settings.getOrg() });
  });

  router.post('/api/auth/logout', (ctx) => {
    const token = ctx.cookies[COOKIE];
    if (token) core.directory.deleteSession(token);
    ctx.setCookie(COOKIE, '', { maxAge: 0, httpOnly: true, sameSite: 'Lax', path: '/' });
    sendJson(ctx.res, 200, { ok: true });
  });

  router.get('/api/me', (ctx) => {
    const user = requireAuth(ctx);
    const row = core.directory.getUserRow(user.id);
    sendJson(ctx.res, 200, {
      user: row ? core.directory.toPublicUser(row, true) : user,
      org: core.settings.getOrg(),
      unreadCount: core.notifications.unreadCount(user.id),
      hasVoiceprint: Boolean(core.voice.getActiveTemplate(user.id)),
    });
  });

  router.patch('/api/me', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<Record<string, unknown>>(ctx.req);
    const row = core.directory.getUserRow(user.id);
    if (!row) throw notFound('成员不存在');
    const patch: { displayName?: string; email?: string; password?: string } = {};
    if (typeof body.displayName === 'string') patch.displayName = body.displayName;
    if (typeof body.email === 'string') patch.email = body.email;
    if (typeof body.password === 'string' && body.password) {
      if (!verifyPassword(String(body.currentPassword ?? ''), row.password_hash)) throw badRequest('当前密码不正确');
      patch.password = body.password;
    }
    const updated = core.directory.updateUser(user.id, patch, user.id);
    sendJson(ctx.res, 200, { user: updated });
  });

  // ---------- notifications ----------
  router.get('/api/notifications', (ctx) => {
    const user = requireAuth(ctx);
    sendJson(ctx.res, 200, { notifications: core.notifications.listNotifications(user.id), unreadCount: core.notifications.unreadCount(user.id) });
  });

  router.post('/api/notifications/:id/read', (ctx) => {
    const user = requireAuth(ctx);
    const row = core.db.get<{ id: string }>('SELECT id FROM notifications WHERE id = ? AND user_id = ?', ctx.params.id, user.id);
    if (!row) throw notFound('通知不存在');
    core.db.run('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL', new Date(core.now()).toISOString(), ctx.params.id, user.id);
    sendJson(ctx.res, 200, { ok: true, unreadCount: core.notifications.unreadCount(user.id) });
  });

  router.post('/api/notifications/read-all', (ctx) => {
    const user = requireAuth(ctx);
    core.db.run('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', new Date(core.now()).toISOString(), user.id);
    sendJson(ctx.res, 200, { ok: true, unreadCount: 0 });
  });

  // ---------- directory ----------
  router.get('/api/users', (ctx) => {
    requireAuth(ctx);
    const users = core.directory.listActiveMembersBasic();
    sendJson(ctx.res, 200, { users });
  });

  router.get('/api/teams', (ctx) => {
    requireAuth(ctx);
    sendJson(ctx.res, 200, { teams: core.directory.listTeams() });
  });

  router.get('/api/series', (ctx) => {
    const user = requireAuth(ctx);
    const rows = core.directory.listSeriesAccessible(user.id, user.isAdmin);
    const tplCounts = new Map<string, number>();
    for (const t of core.db.all<{ series_id: string | null; c: number }>(
      'SELECT series_id, COUNT(*) AS c FROM minutes_templates WHERE series_id IS NOT NULL GROUP BY series_id',
    )) {
      if (t.series_id) tplCounts.set(t.series_id, t.c);
    }
    sendJson(ctx.res, 200, {
      series: rows.map((s) => ({
        ...s,
        isPreset: Boolean(s.is_preset),
        canManage: core.directory.canManageSeries(user, s),
        templateCount: tplCounts.get(s.id) ?? 0,
      })),
    });
  });

  router.post('/api/series', async (ctx) => {
    const user = requireAdmin(ctx);
    const body = await readJson<Record<string, unknown>>(ctx.req);
    let row = core.directory.createSeries({ name: String(body.name ?? ''), description: String(body.description ?? '') }, user.id);
    const extraKeys = ['redheadTitle', 'issueDept', 'docNoPrefix', 'defaultAttendeesNote', 'leaderTitles', 'seriesPrompt', 'defaultTemplateId'];
    if (extraKeys.some((k) => body[k] !== undefined)) {
      const patch: Record<string, unknown> = {};
      for (const k of extraKeys) if (body[k] !== undefined) patch[k] = body[k];
      row = core.directory.updateSeries(user, row.id, patch);
    }
    sendJson(ctx.res, 201, { series: row });
  });

  router.put('/api/series/:id', async (ctx) => {
    const user = requireAdmin(ctx);
    const body = await readJson<Record<string, unknown>>(ctx.req);
    const row = core.directory.updateSeries(user, ctx.params.id, body);
    sendJson(ctx.res, 200, { series: row });
  });

  router.delete('/api/series/:id', (ctx) => {
    const user = requireAdmin(ctx);
    core.directory.deleteSeries(user, ctx.params.id);
    sendJson(ctx.res, 200, { ok: true });
  });

  // ---------- minutes templates (workshop) ----------
  router.get('/api/minutes-templates', (ctx) => {
    const user = requireAuth(ctx);
    const seriesId = ctx.query.get('seriesId');
    const templates = core.minutes.listTemplates(user, seriesId === null ? undefined : seriesId === '' ? '' : seriesId);
    sendJson(ctx.res, 200, { templates });
  });

  router.post('/api/minutes-templates/extract', async (ctx) => {
    const user = requireAdmin(ctx);
    const contentType = ctx.req.headers['content-type'] ?? '';
    if (contentType.includes('multipart/form-data')) {
      const parsed = await readMultipart(ctx.req, { maxFileBytes: 10 * 1024 * 1024, maxFiles: 1 });
      const file = parsed.files.find((f) => f.field === 'file') ?? parsed.files[0];
      const pastedText = (parsed.fields.pastedText ?? '').trim();
      const hintName = (parsed.fields.hintName ?? '').trim();
      if (!file && !pastedText) throw badRequest('请上传纪要样例文件（.docx/.doc/.wps/.txt）或粘贴纪要正文');
      const draft = await core.minutes.extractTemplate(user, {
        filename: file?.filename ?? '',
        buffer: file?.data ?? null,
        pastedText: file ? undefined : pastedText,
        hintName,
      });
      sendJson(ctx.res, 200, { draft });
      return;
    }
    const body = await readJson<{ pastedText?: string; hintName?: string }>(ctx.req);
    const pastedText = String(body.pastedText ?? '').trim();
    if (pastedText.length < 30) throw badRequest('请粘贴完整的会议纪要正文（至少 30 字）');
    const draft = await core.minutes.extractTemplate(user, { pastedText, hintName: String(body.hintName ?? '').trim() });
    sendJson(ctx.res, 200, { draft });
  });

  router.get('/api/minutes-templates/:id', (ctx) => {
    const user = requireAuth(ctx);
    const templates = core.minutes.listTemplates(user, undefined);
    const found = templates.find((t) => t.id === ctx.params.id);
    if (!found) throw notFound('纪要模板不存在');
    sendJson(ctx.res, 200, { template: found });
  });

  router.post('/api/minutes-templates', async (ctx) => {
    const user = requireAdmin(ctx);
    const body = await readJson<Record<string, unknown>>(ctx.req);
    const template = await core.minutes.createTemplate(user, body);
    sendJson(ctx.res, 201, { template });
  });

  router.put('/api/minutes-templates/:id', async (ctx) => {
    const user = requireAdmin(ctx);
    const body = await readJson<Record<string, unknown>>(ctx.req);
    const template = await core.minutes.updateTemplate(user, ctx.params.id, body);
    sendJson(ctx.res, 200, { template });
  });

  router.delete('/api/minutes-templates/:id', (ctx) => {
    const user = requireAdmin(ctx);
    core.minutes.deleteTemplate(user, ctx.params.id);
    sendJson(ctx.res, 200, { ok: true });
  });

  router.post('/api/minutes-templates/:id/master', async (ctx) => {
    const user = requireAdmin(ctx);
    const parsed = await readMultipart(ctx.req, { maxFileBytes: 10 * 1024 * 1024, maxFiles: 1 });
    const file = parsed.files.find((f) => f.field === 'file') ?? parsed.files[0];
    if (!file) throw badRequest('请选择要上传的 Word 母版文件');
    const applyLayout = parsed.fields.applyDetectedLayout !== '0' && parsed.fields.applyDetectedLayout !== 'false';
    const template = await core.minutes.uploadTemplateMaster(user, ctx.params.id, file.filename, file.data, { applyDetectedLayout: applyLayout });
    sendJson(ctx.res, 200, { template });
  });

  // ---------- meetings ----------
  router.get('/api/meetings', (ctx) => {
    const user = requireAuth(ctx);
    const meetings = core.meetings.listMeetings(user, {
      seriesId: ctx.query.get('seriesId') || undefined,
      teamId: ctx.query.get('teamId') || undefined,
      from: ctx.query.get('from') || undefined,
      to: ctx.query.get('to') || undefined,
      q: ctx.query.get('q') || undefined,
    });
    sendJson(ctx.res, 200, { meetings });
  });

  router.post('/api/meetings', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<Record<string, unknown>>(ctx.req);
    const meeting = core.meetings.createMeeting(user, {
      title: String(body.title ?? ''),
      startedAt: String(body.startedAt ?? ''),
      teamId: (body.teamId as string | null) ?? null,
      seriesId: (body.seriesId as string | null) ?? null,
      participantIds: Array.isArray(body.participantIds) ? (body.participantIds as string[]) : [],
      agendas: Array.isArray(body.agendas) ? (body.agendas as { title: string; content?: string }[]) : [],
    });
    sendJson(ctx.res, 201, { meeting });
  });

  router.delete('/api/meetings/:id', (ctx) => {
    const user = requireAuth(ctx);
    const result = core.meetings.deleteMeeting(user, ctx.params.id);
    sendJson(ctx.res, 200, result);
  });

  router.get('/api/meetings/:id', (ctx) => {
    const user = requireAuth(ctx);
    sendJson(ctx.res, 200, core.meetings.getMeetingDetail(user, ctx.params.id));
  });

  router.patch('/api/meetings/:id', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<Record<string, unknown>>(ctx.req);
    const meeting = core.meetings.updateMeeting(user, ctx.params.id, body);
    sendJson(ctx.res, 200, { meeting });
  });

  // ---------- meeting minutes (standard-format generation & export) ----------
  router.get('/api/minutes/template', (ctx) => {
    const user = requireAuth(ctx);
    sendJson(ctx.res, 200, core.minutes.getTemplateInfo(user));
  });

  router.post('/api/minutes/template/parse', async (ctx) => {
    requireAuth(ctx);
    const parsed = await readMultipart(ctx.req, { maxFileBytes: 10 * 1024 * 1024, maxFiles: 1 });
    const file = parsed.files.find((f) => f.field === 'file') ?? parsed.files[0];
    if (!file) throw badRequest('请选择要上传的模板文件');
    const templateText = await core.minutes.parseTemplateUpload(file.filename, file.data);
    sendJson(ctx.res, 200, { templateText });
  });

  router.get('/api/meetings/:id/minutes', (ctx) => {
    const user = requireAuth(ctx);
    sendJson(ctx.res, 200, core.minutes.view(user, ctx.params.id));
  });

  router.post('/api/meetings/:id/minutes/generate', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ templateId?: string; extraInstruction?: string; templateText?: string; engine?: string }>(ctx.req);
    core.minutes.enqueue(user, ctx.params.id, {
      trigger: 'manual',
      templateId: body.templateId ? String(body.templateId) : undefined,
      extraInstruction: String(body.extraInstruction ?? body.templateText ?? ''),
      engine: body.engine === 'rule' ? 'rule' : 'auto',
    });
    sendJson(ctx.res, 202, core.minutes.view(user, ctx.params.id));
  });

  router.post('/api/meetings/:id/minutes/upload', async (ctx) => {
    const user = requireAuth(ctx);
    requireMeetingAccess(core, user, ctx.params.id, { organizerOnly: true });
    const parsed = await readMultipart(ctx.req, { maxFileBytes: 10 * 1024 * 1024, maxFiles: 1 });
    const file = parsed.files.find((f) => f.field === 'file') ?? parsed.files[0];
    if (!file) throw badRequest('请选择要上传的修改稿文件');
    sendJson(ctx.res, 200, core.minutes.uploadRevised(user, ctx.params.id, file.filename, file.data));
  });

  router.post('/api/meetings/:id/minutes/confirm', (ctx) => {
    const user = requireAuth(ctx);
    sendJson(ctx.res, 200, core.minutes.setReviewStatus(user, ctx.params.id, true));
  });

  router.post('/api/meetings/:id/minutes/reopen', (ctx) => {
    const user = requireAuth(ctx);
    sendJson(ctx.res, 200, core.minutes.setReviewStatus(user, ctx.params.id, false));
  });

  router.get('/api/meetings/:id/minutes/export', (ctx) => {
    const user = requireAuth(ctx);
    const format = ctx.query.get('format') === 'md' ? 'md' : 'docx';
    const out = core.minutes.exportBuffer(user, ctx.params.id, format);
    ctx.res.statusCode = 200;
    ctx.res.setHeader('Content-Type', out.mime);
    ctx.res.setHeader('Content-Length', String(out.buffer.length));
    ctx.res.setHeader('Cache-Control', 'private, no-store');
    ctx.res.setHeader('X-Content-Type-Options', 'nosniff');
    ctx.res.setHeader('Content-Disposition', `attachment; filename="meeting-minutes.${format}"; filename*=UTF-8''${encodeURIComponent(out.filename)}`);
    ctx.res.end(out.buffer);
  });

  router.post('/api/meetings/:id/materials/minutes', async (ctx) => {
    const user = requireAuth(ctx);
    requireMeetingAccess(core, user, ctx.params.id, { organizerOnly: true });
    const parsed = await readMultipart(ctx.req, { maxFileBytes: core.config.maxUploadBytes, maxFiles: 1 });
    const file = parsed.files.find((f) => f.field === 'file') ?? parsed.files[0];
    if (!file) throw badRequest('请选择要上传的纪要文件');
    const material = core.materials.createTextMaterial(user, ctx.params.id, file);
    sendJson(ctx.res, 201, { material });
  });

  router.post('/api/meetings/:id/materials/audio', async (ctx) => {
    const user = requireAuth(ctx);
    requireMeetingAccess(core, user, ctx.params.id, { organizerOnly: true });
    const parsed = await readMultipart(ctx.req, { maxFileBytes: core.config.maxUploadBytes, maxFiles: 1 });
    const file = parsed.files.find((f) => f.field === 'file') ?? parsed.files[0];
    if (!file) throw badRequest('请选择要上传的录音文件');
    const material = core.materials.createAudioMaterial(user, ctx.params.id, file);
    sendJson(ctx.res, 201, { material });
  });

  router.get('/api/materials/:id/file', (ctx) => {
    const user = requireAuth(ctx);
    const mat = core.materials.getMaterial(ctx.params.id);
    requireMeetingAccess(core, user, mat.meeting_id);
    const abs = core.materials.absPath(mat.stored_path);
    const download = ctx.query.get('download') === '1';
    sendFile(ctx.req, ctx.res, abs, {
      contentType: mat.mime_type,
      ...(download ? { downloadName: mat.original_filename } : {}),
    });
  });

  router.post('/api/materials/:id/retry-transcription', (ctx) => {
    const user = requireAuth(ctx);
    const material = core.materials.retryTranscription(user, ctx.params.id);
    sendJson(ctx.res, 200, { material });
  });

  router.post('/api/materials/:id/retry-extraction', (ctx) => {
    const user = requireAuth(ctx);
    const run = core.extraction.retryExtraction(user, ctx.params.id);
    sendJson(ctx.res, 202, { run });
  });

  router.post('/api/segments/:id/rename', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ userId?: string | null; displayName?: string | null; clear?: boolean }>(ctx.req);
    const result = core.materials.renameSegment(user, ctx.params.id, body);
    sendJson(ctx.res, 200, result);
  });

  router.post('/api/meetings/:id/segments/batch-rename', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ speakerKey?: string; materialId?: string; userId?: string; displayName?: string; clear?: boolean }>(ctx.req);
    const result = core.materials.batchRename(user, ctx.params.id, { ...body, speakerKey: String(body.speakerKey ?? '') });
    sendJson(ctx.res, 200, result);
  });

  router.post('/api/segments/:id/split', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ atMs?: number; ratio?: number; textOffset?: number }>(ctx.req);
    const result = core.materials.splitSegment(user, ctx.params.id, body);
    sendJson(ctx.res, 200, result);
  });

  router.post('/api/segments/:id/text', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ text?: unknown }>(ctx.req);
    const result = core.materials.updateSegmentText(user, ctx.params.id, body);
    sendJson(ctx.res, 200, result);
  });

  // ---------- candidates ----------
  router.patch('/api/candidates/:id', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<Record<string, unknown>>(ctx.req);
    const candidate = core.extraction.updateCandidate(user, ctx.params.id, body);
    sendJson(ctx.res, 200, { candidate });
  });

  router.post('/api/candidates/:id/publish', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ reviewerId?: string | null; originExcerpt?: string[]; publicSummary?: string }>(ctx.req);
    const result = core.items.publishCandidate(user, ctx.params.id, body);
    sendJson(ctx.res, 200, result);
  });

  router.post('/api/candidates/:id/discard', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ reason?: string }>(ctx.req);
    const candidate = core.extraction.discardCandidate(user, ctx.params.id, body.reason);
    sendJson(ctx.res, 200, { candidate });
  });

  router.post('/api/meetings/:id/candidates', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<Record<string, unknown>>(ctx.req);
    const candidate = core.extraction.addManualCandidate(user, ctx.params.id, body);
    sendJson(ctx.res, 201, { candidate });
  });

  router.post('/api/meetings/:id/candidates/merge', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ primaryId?: string; secondaryId?: string }>(ctx.req);
    const candidate = core.extraction.mergeCandidates(user, ctx.params.id, { primaryId: String(body.primaryId ?? ''), secondaryId: String(body.secondaryId ?? '') });
    sendJson(ctx.res, 200, { candidate });
  });

  router.get('/api/meetings/:id/ref-candidates', (ctx) => {
    const user = requireAuth(ctx);
    const items = core.meetings.listReferenceCandidates(user, ctx.params.id);
    sendJson(ctx.res, 200, { items });
  });

  router.post('/api/meetings/:id/refs', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ itemId?: string; summary?: string }>(ctx.req);
    const ref = core.meetings.addItemRef(user, ctx.params.id, { itemId: String(body.itemId ?? ''), summary: body.summary });
    sendJson(ctx.res, 201, { ref });
  });

  // ---------- items ----------
  router.get('/api/board', (ctx) => {
    requireAuth(ctx);
    sendJson(ctx.res, 200, buildBoardOverview(core));
  });

  router.get('/api/dashboard', (ctx) => {
    const user = requireAuth(ctx);
    sendJson(ctx.res, 200, core.items.dashboard(user));
  });

  router.get('/api/items', (ctx) => {
    const user = requireAuth(ctx);
    const scope = ctx.query.get('scope') ?? 'owned';
    if (!['owned', 'reviewing', 'organized'].includes(scope)) throw badRequest('scope 参数无效');
    sendJson(ctx.res, 200, { items: core.items.listItemsForScope(user, scope as 'owned' | 'reviewing' | 'organized') });
  });

  router.get('/api/items/:id', (ctx) => {
    const user = requireAuth(ctx);
    sendJson(ctx.res, 200, core.items.getItemDetail(user, ctx.params.id));
  });

  router.post('/api/items/:id/progress', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ note?: string }>(ctx.req);
    sendJson(ctx.res, 200, core.items.addProgress(user, ctx.params.id, { note: String(body.note ?? '') }));
  });

  router.post('/api/items/:id/block', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ blocked?: boolean; note?: string }>(ctx.req);
    sendJson(ctx.res, 200, core.items.setBlocked(user, ctx.params.id, { blocked: body.blocked === true, note: body.note }));
  });

  router.post('/api/items/:id/help', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ message?: string }>(ctx.req);
    sendJson(ctx.res, 200, core.items.requestHelp(user, ctx.params.id, { message: String(body.message ?? '') }));
  });

  router.post('/api/items/:id/extensions', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ newDueDate?: string; reason?: string }>(ctx.req);
    sendJson(ctx.res, 201, core.items.requestExtension(user, ctx.params.id, { newDueDate: String(body.newDueDate ?? ''), reason: String(body.reason ?? '') }));
  });

  router.post('/api/extensions/:id/decide', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ approve?: boolean; note?: string }>(ctx.req);
    sendJson(ctx.res, 200, core.items.decideExtension(user, ctx.params.id, { approve: body.approve === true, note: body.note }));
  });

  router.post('/api/items/:id/submit', async (ctx) => {
    const user = requireAuth(ctx);
    let note = '';
    let files: { field: string; filename: string; mimeType: string; data: Buffer }[] = [];
    const ct = ctx.req.headers['content-type'] ?? '';
    if (ct.includes('multipart/form-data')) {
      const parsed = await readMultipart(ctx.req, {
        maxFileBytes: core.config.maxEvidenceBytes,
        maxFiles: 10,
        totalMaxBytes: core.config.maxEvidenceBytes * 2,
      });
      note = parsed.fields.note ?? '';
      files = parsed.files.filter((f) => f.field === 'files' || f.field === 'files[]' || f.field === 'file' || f.field === 'attachments');
    } else {
      const body = await readJson<{ note?: string }>(ctx.req);
      note = String(body.note ?? '');
    }
    const result = await core.items.submitResult(user, ctx.params.id, { note, files });
    sendJson(ctx.res, 201, result);
  });

  router.post('/api/items/:id/review', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ decision?: string; note?: string; submissionId?: string }>(ctx.req);
    const result = core.items.reviewSubmission(user, ctx.params.id, {
      decision: body.decision === 'close' ? 'close' : body.decision === 'return' ? 'return' : (body.decision as 'close' | 'return'),
      note: body.note,
      submissionId: body.submissionId,
    });
    sendJson(ctx.res, 200, result);
  });

  router.post('/api/items/:id/reassign', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ newOwnerId?: string; reason?: string }>(ctx.req);
    sendJson(ctx.res, 200, core.items.reassign(user, ctx.params.id, { newOwnerId: String(body.newOwnerId ?? ''), reason: String(body.reason ?? '') }));
  });

  router.post('/api/items/:id/revoke', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ reason?: string }>(ctx.req);
    sendJson(ctx.res, 200, core.items.revoke(user, ctx.params.id, { reason: String(body.reason ?? '') }));
  });

  router.post('/api/items/:id/reopen', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ reason?: string }>(ctx.req);
    sendJson(ctx.res, 200, core.items.reopen(user, ctx.params.id, { reason: String(body.reason ?? '') }));
  });

  router.post('/api/items/:id/reviewer', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ reviewerId?: string | null }>(ctx.req);
    sendJson(ctx.res, 200, core.items.setReviewer(user, ctx.params.id, { reviewerId: body.reviewerId ?? null }));
  });

  router.post('/api/items/:id/summary/suggest', async (ctx) => {
    const user = requireAuth(ctx);
    sendJson(ctx.res, 200, await core.items.suggestSummary(user, ctx.params.id));
  });

  router.put('/api/items/:id/public-summary', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ summary?: string }>(ctx.req);
    sendJson(ctx.res, 200, core.items.updatePublicSummary(user, ctx.params.id, { summary: String(body.summary ?? '') }));
  });

  router.post('/api/items/:id/feedback', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ content?: string; meetingId?: string; suggestedSummary?: string }>(ctx.req);
    sendJson(ctx.res, 201, core.items.submitFeedback(user, ctx.params.id, {
      content: String(body.content ?? ''),
      meetingId: body.meetingId,
      suggestedSummary: body.suggestedSummary,
    }));
  });

  router.post('/api/feedback/:id/review', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ decision?: string; summary?: string; note?: string }>(ctx.req);
    if (body.decision !== 'approve' && body.decision !== 'reject') throw badRequest('审核决定无效');
    sendJson(ctx.res, 200, core.items.reviewFeedback(user, ctx.params.id, { decision: body.decision, summary: body.summary, note: body.note }));
  });

  router.get('/api/evidence/:id/download', (ctx) => {
    const user = requireAuth(ctx);
    const ev = core.items.getEvidenceForDownload(user, ctx.params.id);
    sendFile(ctx.req, ctx.res, ev.absPath, { contentType: ev.mimeType, downloadName: ev.filename });
  });

  // ---------- voiceprint ----------
  router.get('/api/me/voiceprint', (ctx) => {
    const user = requireAuth(ctx);
    sendJson(ctx.res, 200, core.voice.myVoiceprint(user));
  });

  router.post('/api/me/voiceprint/consent', async (ctx) => {
    const user = requireAuth(ctx);
    await readJson(ctx.req);
    sendJson(ctx.res, 200, { consent: core.voice.recordConsent(user.id) });
  });

  router.post('/api/me/voiceprint/enrollments', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ mode?: string; consent?: boolean }>(ctx.req);
    const enrollment = core.voice.startEnrollment(user, { mode: body.mode as 'mic' | 'upload' | 'history', consent: body.consent === true });
    sendJson(ctx.res, 201, { enrollment });
  });

  router.get('/api/me/voiceprint/enrollments/:id', (ctx) => {
    const user = requireAuth(ctx);
    sendJson(ctx.res, 200, { enrollment: core.voice.enrollmentView(core.voice.requireOwnEnrollment(user, ctx.params.id)) });
  });

  router.post('/api/me/voiceprint/enrollments/:id/samples', async (ctx) => {
    const user = requireAuth(ctx);
    const parsed = await readMultipart(ctx.req, { maxFileBytes: core.config.maxUploadBytes, maxFiles: 1 });
    const file = parsed.files.find((f) => f.field === 'file') ?? parsed.files[0];
    if (!file) throw badRequest('请选择音频文件');
    const enrollment = core.voice.addSample(user, ctx.params.id, file);
    sendJson(ctx.res, 200, { enrollment });
  });

  router.delete('/api/me/voiceprint/enrollments/:id/samples/:sampleId', (ctx) => {
    const user = requireAuth(ctx);
    const enrollment = core.voice.removeSample(user, ctx.params.id, ctx.params.sampleId);
    sendJson(ctx.res, 200, { enrollment });
  });

  router.post('/api/me/voiceprint/enrollments/:id/history', async (ctx) => {
    const user = requireAuth(ctx);
    const body = await readJson<{ segmentId?: string }>(ctx.req);
    const enrollment = await core.voice.addHistorySample(user, ctx.params.id, String(body.segmentId ?? ''));
    sendJson(ctx.res, 200, { enrollment });
  });

  router.post('/api/me/voiceprint/enrollments/:id/submit', async (ctx) => {
    const user = requireAuth(ctx);
    const result = await core.voice.submitEnrollment(user, ctx.params.id);
    sendJson(ctx.res, 200, result);
  });

  router.post('/api/me/voiceprint/revoke', async (ctx) => {
    const user = requireAuth(ctx);
    await readJson(ctx.req);
    sendJson(ctx.res, 200, core.voice.revoke(user));
  });

  // ---------- admin ----------
  router.get('/api/admin/users', (ctx) => {
    requireAdmin(ctx);
    sendJson(ctx.res, 200, { users: core.directory.listUsers({ includeEmail: true }) });
  });

  router.post('/api/admin/users', async (ctx) => {
    const admin = requireAdmin(ctx);
    const body = await readJson<Record<string, unknown>>(ctx.req);
    const user = core.directory.createUser({
      username: String(body.username ?? ''),
      password: String(body.password ?? ''),
      displayName: String(body.displayName ?? ''),
      email: typeof body.email === 'string' ? body.email : '',
      isAdmin: body.isAdmin === true,
      active: body.active !== false,
      teamIds: Array.isArray(body.teamIds) ? (body.teamIds as string[]) : [],
      actorId: admin.id,
    });
    sendJson(ctx.res, 201, { user });
  });

  router.patch('/api/admin/users/:id', async (ctx) => {
    const admin = requireAdmin(ctx);
    const body = await readJson<Record<string, unknown>>(ctx.req);
    const patch: { displayName?: string; email?: string; isAdmin?: boolean; active?: boolean; password?: string; teamIds?: string[] } = {};
    if (typeof body.displayName === 'string') patch.displayName = body.displayName;
    if (typeof body.email === 'string') patch.email = body.email;
    if (typeof body.isAdmin === 'boolean') patch.isAdmin = body.isAdmin;
    if (typeof body.active === 'boolean') patch.active = body.active;
    if (typeof body.password === 'string') patch.password = body.password;
    if (Array.isArray(body.teamIds)) patch.teamIds = body.teamIds as string[];
    const user = core.directory.updateUser(ctx.params.id, patch, admin.id);
    sendJson(ctx.res, 200, { user });
  });

  router.post('/api/admin/teams', async (ctx) => {
    const admin = requireAdmin(ctx);
    const body = await readJson<{ name?: string; description?: string; memberIds?: string[] }>(ctx.req);
    const team = core.directory.createTeam({ name: String(body.name ?? ''), description: body.description, memberIds: body.memberIds }, admin.id);
    sendJson(ctx.res, 201, { team });
  });

  router.patch('/api/admin/teams/:id', async (ctx) => {
    const admin = requireAdmin(ctx);
    const body = await readJson<{ name?: string; description?: string; memberIds?: string[] }>(ctx.req);
    const team = core.directory.updateTeam(ctx.params.id, body, admin.id);
    sendJson(ctx.res, 200, { team });
  });

  router.delete('/api/admin/teams/:id', (ctx) => {
    const admin = requireAdmin(ctx);
    core.directory.deleteTeam(ctx.params.id, admin.id);
    sendJson(ctx.res, 200, { ok: true });
  });

  router.get('/api/admin/settings', (ctx) => {
    requireAdmin(ctx);
    sendJson(ctx.res, 200, {
      settings: { ...core.settings.publicSettings(), voiceEngine: describeVoiceEngine(core) },
    });
  });

  router.put('/api/admin/settings/:section', async (ctx) => {
    const admin = requireAdmin(ctx);
    const body = await readJson<Record<string, unknown>>(ctx.req);
    const section = ctx.params.section;
    if (section === 'org') core.settings.updateOrg(body, admin.id);
    else if (section === 'text-provider') core.settings.updateText(body, admin.id);
    else if (section === 'transcription') core.settings.updateTranscription(body, admin.id);
    else if (section === 'email') core.settings.updateEmail(body, admin.id);
    else if (section === 'webhook') core.settings.updateWebhook(body, admin.id);
    else if (section === 'reminders') core.settings.updateReminders(body, admin.id);
    else if (section === 'voice') core.settings.updateVoice(body, admin.id);
    else if (section === 'minutes') core.settings.updateMinutes(body, admin.id);
    else throw notFound('未知设置分组');
    core.audit(admin.id, 'settings.update', 'settings', section, { fields: Object.keys(body) });
    sendJson(ctx.res, 200, {
      settings: { ...core.settings.publicSettings(), voiceEngine: describeVoiceEngine(core) },
    });
  });

  router.post('/api/admin/settings/test', async (ctx) => {
    requireAdmin(ctx);
    const body = await readJson<{ target?: string; override?: Record<string, unknown> }>(ctx.req);
    const target = body.target;
    const override = body.override ?? {};
    if (target === 'text') {
      const mode = override.mode === 'mock' || override.mode === 'openai' ? override.mode : undefined;
      const active = createActiveTextProvider(core, {
        mode,
        baseUrl: typeof override.baseUrl === 'string' && override.baseUrl ? override.baseUrl : undefined,
        model: typeof override.model === 'string' && override.model ? override.model : undefined,
        apiKey: typeof override.apiKey === 'string' && override.apiKey.trim() ? override.apiKey.trim() : undefined,
      });
      const result = await active.provider.testConnection();
      sendJson(ctx.res, 200, { target, ...result });
      return;
    }
    if (target === 'transcription') {
      const result = await core.transcription.testTranscription(override as TranscriptionProviderOverride);
      sendJson(ctx.res, 200, { target, ...result });
      return;
    }
    if (target === 'email') {
      const result = await core.notifications.testEmail(override);
      sendJson(ctx.res, 200, { target, ...result });
      return;
    }
    if (target === 'webhook') {
      const result = await core.notifications.testWebhook(override);
      sendJson(ctx.res, 200, { target, ...result });
      return;
    }
    throw badRequest('测试目标无效');
  });

  router.get('/api/admin/outbox', (ctx) => {
    requireAdmin(ctx);
    const status = ctx.query.get('status') || undefined;
    let rows = core.notifications.listFailures(200);
    if (status) rows = rows.filter((r) => r.status === status);
    sendJson(ctx.res, 200, { outbox: rows });
  });

  router.post('/api/admin/outbox/:id/retry', async (ctx) => {
    const admin = requireAdmin(ctx);
    try {
      core.notifications.retryOutbox(ctx.params.id, admin.id);
    } catch (e) {
      throw badRequest(e instanceof Error ? e.message : '重试失败');
    }
    void core.notifications.dispatchPending().catch(() => undefined);
    sendJson(ctx.res, 200, { ok: true });
  });

  router.get('/api/admin/summary', (ctx) => {
    requireAdmin(ctx);
    const counts = {
      users: core.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM users')?.c ?? 0,
      teams: core.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM teams')?.c ?? 0,
      meetings: core.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM meetings')?.c ?? 0,
      items: core.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM items')?.c ?? 0,
      pendingJobs: core.jobs.pendingCount(),
      pendingOutbox: core.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM notification_outbox WHERE status = 'pending'")?.c ?? 0,
      failedOutbox: core.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM notification_outbox WHERE status = 'failed'")?.c ?? 0,
      voiceTemplatesActive: core.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM voiceprint_templates WHERE status = 'active'")?.c ?? 0,
    };
    sendJson(ctx.res, 200, { counts, schemaVersion: core.db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")?.value ?? '0' });
  });
}
