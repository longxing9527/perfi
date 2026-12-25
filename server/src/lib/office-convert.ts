import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { badRequest } from './errors.ts';

let cachedSoffice: string | null | undefined;

export function findSoffice(): string | null {
  if (process.env.PERFI_SOFFICE_PATH && fs.existsSync(process.env.PERFI_SOFFICE_PATH)) return process.env.PERFI_SOFFICE_PATH;
  if (cachedSoffice !== undefined) return cachedSoffice;
  const candidates = [
    '/opt/homebrew/bin/soffice',
    '/usr/local/bin/soffice',
    '/usr/bin/soffice',
    '/Applications/LibreOffice.app/Contents/MacOS/soffice',
    'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) {
        cachedSoffice = c;
        return c;
      }
    } catch {
      // ignore
    }
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, process.platform === 'win32' ? 'soffice.exe' : 'soffice');
    try {
      if (fs.existsSync(full)) {
        cachedSoffice = full;
        return full;
      }
    } catch {
      // ignore
    }
  }
  cachedSoffice = null;
  return null;
}

/** Convert legacy .doc / .wps files to .docx via LibreOffice with an isolated user profile (safe for concurrency). */
export function convertOfficeToDocx(filename: string, buffer: Buffer): Buffer {
  const soffice = findSoffice();
  if (!soffice) {
    throw badRequest('当前环境未安装 LibreOffice，无法直接解析 .doc/.wps 文件。请安装 LibreOffice 后将文件另存为 .docx 再上传，或直接粘贴纪要文字。');
  }
  const ext = (path.extname(filename).toLowerCase().replace('.', '') || 'doc').replace(/[^a-z0-9]/g, '') || 'doc';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'perfi-lo-'));
  try {
    const inputPath = path.join(tmpDir, `source.${ext}`);
    fs.writeFileSync(inputPath, buffer);
    const profileDir = path.join(tmpDir, 'lo-profile');
    const profileUrl = `file://${profileDir.replace(/\\/g, '/')}`;
    const res = spawnSync(
      soffice,
      [`-env:UserInstallation=${profileUrl}`, '--headless', '--norestore', '--convert-to', 'docx', '--outdir', tmpDir, inputPath],
      { encoding: 'utf8', timeout: 45000, maxBuffer: 4 * 1024 * 1024 },
    );
    if (res.error) throw badRequest(`Word 文档转换失败：${res.error.message}`);
    const outPath = path.join(tmpDir, 'source.docx');
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
      throw badRequest('无法读取该 Word 文档内容，请尝试在 Word/WPS 中另存为 .docx 后重新上传');
    }
    return fs.readFileSync(outPath);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
}
