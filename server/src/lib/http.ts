import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { AppError, badRequest, notFound } from './errors.ts';

export interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  path: string;
  method: string;
  user?: { id: string; username: string; displayName: string; isAdmin: boolean };
  cookies: Record<string, string>;
  setCookie: (name: string, value: string, opts?: { maxAge?: number; httpOnly?: boolean; sameSite?: 'Lax' | 'Strict'; path?: string }) => void;
}

export type Handler = (ctx: Ctx) => Promise<void> | void;

interface Route {
  method: string;
  pattern: string;
  regex: RegExp;
  keys: string[];
  handler: Handler;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export class Router {
  routes: Route[] = [];

  add(method: string, pattern: string, handler: Handler): void {
    const keys: string[] = [];
    const regexStr = pattern.replace(/:[A-Za-z0-9_]+/g, (m) => {
      keys.push(m.slice(1));
      return '([^/]+)';
    });
    this.routes.push({ method, pattern, regex: new RegExp(`^${regexStr}$`), keys, handler });
  }

  get(p: string, h: Handler): void { this.add('GET', p, h); }
  post(p: string, h: Handler): void { this.add('POST', p, h); }
  put(p: string, h: Handler): void { this.add('PUT', p, h); }
  patch(p: string, h: Handler): void { this.add('PATCH', p, h); }
  delete(p: string, h: Handler): void { this.add('DELETE', p, h); }

  match(method: string, pathname: string): { route: Route; params: Record<string, string> } | null {
    for (const route of this.routes) {
      if (route.method !== method) continue;
      const m = route.regex.exec(pathname);
      if (!m) continue;
      const params: Record<string, string> = {};
      route.keys.forEach((k, i) => {
        params[k] = decodeURIComponent(m[i + 1]);
      });
      return { route, params };
    }
    return null;
  }
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const data = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(data);
}

export async function readJson<T = Record<string, unknown>>(req: http.IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > maxBytes) throw badRequest('请求体过大', 'payload_too_large');
    chunks.push(buf);
  }
  if (size === 0) return {} as T;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
  } catch {
    throw badRequest('请求体不是有效的 JSON');
  }
}

export interface UploadedFile {
  field: string;
  filename: string;
  mimeType: string;
  data: Buffer;
}

export interface MultipartResult {
  fields: Record<string, string>;
  files: UploadedFile[];
}

export async function readMultipart(
  req: http.IncomingMessage,
  opts: { maxFileBytes: number; maxFiles?: number; totalMaxBytes?: number },
): Promise<MultipartResult> {
  const contentType = req.headers['content-type'] ?? '';
  if (!contentType.includes('multipart/form-data')) throw badRequest('请使用 multipart/form-data 上传');
  const { default: Busboy } = await import('busboy');
  return new Promise((resolve, reject) => {
    const fields: Record<string, string> = {};
    const files: UploadedFile[] = [];
    const maxFiles = opts.maxFiles ?? 10;
    const totalMaxBytes = opts.totalMaxBytes ?? opts.maxFileBytes * maxFiles;
    let total = 0;
    let failed = false;
    const fail = (e: AppError) => {
      if (failed) return;
      failed = true;
      req.unpipe();
      req.resume();
      reject(e);
    };
    let bb: ReturnType<typeof Busboy>;
    try {
      bb = Busboy({ headers: req.headers, defParamCharset: 'utf8', limits: { fileSize: opts.maxFileBytes, files: maxFiles, fields: 50, fieldSize: 1024 * 1024 } });
    } catch {
      reject(badRequest('上传格式无效'));
      return;
    }
    bb.on('field', (name, val) => {
      fields[name] = val;
    });
    bb.on('file', (name, stream, info) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let over = false;
      stream.on('data', (c: Buffer) => {
        size += c.length;
        total += c.length;
        if (size > opts.maxFileBytes || total > totalMaxBytes) {
          over = true;
          return;
        }
        chunks.push(c);
      });
      stream.on('limit', () => {
        over = true;
      });
      stream.on('end', () => {
        if (over) {
          fail(new AppError(413, `文件超过大小限制（单个最大 ${Math.round(opts.maxFileBytes / 1024 / 1024)}MB）`, 'payload_too_large'));
          return;
        }
        if (!info.filename) return;
        files.push({
          field: name,
          filename: sanitizeFilename(info.filename),
          mimeType: info.mimeType || 'application/octet-stream',
          data: Buffer.concat(chunks),
        });
      });
      stream.on('error', () => fail(badRequest('文件上传失败')));
    });
    bb.on('error', () => fail(badRequest('上传数据解析失败')));
    bb.on('close', () => {
      if (!failed) resolve({ fields, files });
    });
    req.pipe(bb);
  });
}

export function sanitizeFilename(name: string): string {
  const base = path.basename(name.replace(/\\/g, '/'));
  const cleaned = base.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').trim();
  return cleaned.slice(0, 180) || 'file';
}

export function safeJoin(baseDir: string, relPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const full = path.resolve(resolvedBase, relPath);
  if (full !== resolvedBase && !full.startsWith(resolvedBase + path.sep)) {
    throw new AppError(400, '文件路径无效');
  }
  return full;
}

export function sendFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
  opts: { contentType?: string; downloadName?: string; cacheControl?: string } = {},
): void {
  if (!fs.existsSync(filePath)) throw notFound('文件不存在');
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const mime = opts.contentType || 'application/octet-stream';
  res.setHeader('Content-Type', mime);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', opts.cacheControl ?? 'private, no-store');
  if (opts.downloadName) {
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(opts.downloadName)}`);
  }
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      let start = m[1] ? Number(m[1]) : 0;
      let end = m[2] ? Number(m[2]) : total - 1;
      if (!m[1] && m[2]) {
        start = Math.max(0, total - Number(m[2]));
        end = total - 1;
      }
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
        res.statusCode = 416;
        res.setHeader('Content-Range', `bytes */${total}`);
        res.end();
        return;
      }
      end = Math.min(end, total - 1);
      res.statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', String(end - start + 1));
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
  }
  res.setHeader('Content-Length', String(total));
  fs.createReadStream(filePath).pipe(res);
}

export function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, webDir: string, pathname: string): boolean {
  if (!fs.existsSync(webDir)) return false;
  let rel = pathname === '/' ? '/index.html' : pathname;
  let filePath = path.resolve(webDir, `.${rel}`);
  if (!filePath.startsWith(path.resolve(webDir) + path.sep) && filePath !== path.resolve(webDir)) return false;
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) filePath = path.join(filePath, 'index.html');
  if (!fs.existsSync(filePath)) {
    if (path.extname(pathname)) return false;
    filePath = path.join(webDir, 'index.html');
    if (!fs.existsSync(filePath)) return false;
  }
  const ext = path.extname(filePath).toLowerCase();
  const types: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.map': 'application/json',
  };
  res.setHeader('Content-Type', types[ext] ?? 'application/octet-stream');
  res.setHeader('Cache-Control', ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  fs.createReadStream(filePath).pipe(res);
  void req;
  return true;
}
