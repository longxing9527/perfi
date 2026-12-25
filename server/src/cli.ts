import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unzipSync, zipSync } from 'fflate';

const BACKUP_FORMAT = 'perfi-backup';
const BACKUP_FORMAT_VERSION = 1;
const APP_VERSION = '0.1.0';

interface UploadEntry {
  path: string;
  size: number;
  sha256: string;
}

interface Manifest {
  format: string;
  formatVersion: number;
  appVersion: string;
  schemaVersion: string;
  createdAt: string;
  includesMasterKey: boolean;
  dbFile: string;
  dbSha256: string;
  uploads: UploadEntry[];
  totals: { uploads: number; uploadsBytes: number };
  counts: Record<string, number>;
  checks: {
    pendingJobs: number;
    pendingOutbox: number;
    failedOutbox: number;
    activeVoiceTemplates: number;
  };
}

interface CliArgs {
  cmd: string;
  positional: string[];
  dataDir?: string;
  out?: string;
  force: boolean;
  key?: string;
  noKey: boolean;
}

interface VerifyResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  manifest?: Manifest;
}

function sha256(buf: Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function tmpRoot(): string {
  const dir = process.env.PERFI_TMP_DIR || os.tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sqlStr(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

function timestamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function parseArgs(argv: string[]): CliArgs {
  const cmd = argv[0] ?? 'help';
  const positional: string[] = [];
  const args: CliArgs = { cmd, positional, force: false, noKey: false };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data-dir') args.dataDir = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--key') args.key = argv[++i];
    else if (a === '--force') args.force = true;
    else if (a === '--no-key') args.noKey = true;
    else if (a.startsWith('--')) throw new Error(`未知参数：${a}`);
    else positional.push(a);
  }
  return args;
}

function resolveDataDir(dataDirArg?: string): string {
  return path.resolve(dataDirArg ?? process.env.PERFI_DATA_DIR ?? path.join(process.cwd(), 'data'));
}

function masterKeyPathFor(dataDir: string): string {
  return process.env.PERFI_MASTER_KEY_PATH ? path.resolve(process.env.PERFI_MASTER_KEY_PATH) : path.join(dataDir, 'master.secret');
}

function walkFiles(root: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(root)) return out;
  const visit = (dir: string, rel: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) visit(abs, r);
      else if (ent.isFile()) out.push(r);
    }
  };
  visit(root, '');
  return out.sort();
}

function openDb(file: string): DatabaseSync {
  return new DatabaseSync(file);
}

function hasTable(db: DatabaseSync, table: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as unknown as { name?: string } | undefined;
  return Boolean(row?.name);
}

function countRows(db: DatabaseSync, table: string): number {
  if (!hasTable(db, table)) return 0;
  const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as unknown as { c?: number } | undefined;
  return Number(row?.c ?? 0);
}

function schemaVersionOf(db: DatabaseSync): string {
  if (!hasTable(db, 'meta')) return '0';
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as unknown as { value?: string } | undefined;
  return String(row?.value ?? '0');
}

function integrityOf(db: DatabaseSync): string {
  const rows = db.prepare('PRAGMA integrity_check').all() as unknown as { integrity_check?: string }[];
  return rows.map((r) => String(r.integrity_check ?? '')).join('; ') || 'unknown';
}

function tableCounts(db: DatabaseSync): Record<string, number> {
  return {
    users: countRows(db, 'users'),
    teams: countRows(db, 'teams'),
    meetings: countRows(db, 'meetings'),
    materials: countRows(db, 'materials'),
    candidates: countRows(db, 'candidates'),
    items: countRows(db, 'items'),
    submissions: countRows(db, 'submissions'),
    notifications: countRows(db, 'notifications'),
  };
}

function outboxChecks(db: DatabaseSync): Manifest['checks'] {
  const pendingJobs = countRows(db, 'background_jobs') === 0 ? 0 : queryScalar(db, "SELECT COUNT(*) AS c FROM background_jobs WHERE status IN ('pending','running')");
  const pendingOutbox = queryScalar(db, "SELECT COUNT(*) AS c FROM notification_outbox WHERE status = 'pending'");
  const failedOutbox = queryScalar(db, "SELECT COUNT(*) AS c FROM notification_outbox WHERE status = 'failed'");
  const activeVoiceTemplates = queryScalar(db, "SELECT COUNT(*) AS c FROM voiceprint_templates WHERE status = 'active'");
  return { pendingJobs, pendingOutbox, failedOutbox, activeVoiceTemplates };
}

function queryScalar(db: DatabaseSync, sql: string): number {
  try {
    const row = db.prepare(sql).get() as unknown as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  } catch {
    return 0;
  }
}

function referencedStoredPaths(db: DatabaseSync): string[] {
  const paths = new Set<string>();
  if (hasTable(db, 'materials')) {
    const rows = db.prepare('SELECT stored_path FROM materials').all() as unknown as { stored_path?: string }[];
    for (const r of rows) if (r.stored_path) paths.add(r.stored_path);
  }
  if (hasTable(db, 'submission_evidence')) {
    const rows = db.prepare('SELECT stored_path FROM submission_evidence WHERE stored_path IS NOT NULL').all() as unknown as { stored_path?: string }[];
    for (const r of rows) if (r.stored_path) paths.add(r.stored_path);
  }
  if (hasTable(db, 'voice_enrollments')) {
    const rows = db.prepare('SELECT samples FROM voice_enrollments').all() as unknown as { samples?: string }[];
    for (const r of rows) {
      try {
        const arr = JSON.parse(r.samples || '[]') as { storedPath?: string }[];
        for (const s of arr) if (s.storedPath) paths.add(s.storedPath);
      } catch {
        // ignore malformed draft samples
      }
    }
  }
  return [...paths].sort();
}

function checkArchiveText(entries: Record<string, Uint8Array>, manifest: Manifest): { errors: string[]; warnings: string[]; uploadPaths: Set<string> } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const uploadPaths = new Set<string>();
  for (const u of manifest.uploads) {
    uploadPaths.add(u.path);
    const data = entries[u.path];
    if (!data) {
      errors.push(`缺少附件文件：${u.path}`);
      continue;
    }
    if (data.length !== u.size) errors.push(`附件大小不一致：${u.path}（归档 ${data.length}，清单 ${u.size}）`);
    if (sha256(data) !== u.sha256) errors.push(`附件校验和不一致：${u.path}`);
  }
  if (manifest.includesMasterKey) {
    const key = entries['master.secret'];
    if (!key || key.length === 0) errors.push('清单声明包含主密钥，但归档中缺少 master.secret');
  }
  const dbData = entries['perfi.db'];
  if (!dbData) {
    errors.push('归档中缺少数据库文件 perfi.db');
    return { errors, warnings, uploadPaths };
  }
  if (sha256(dbData) !== manifest.dbSha256) errors.push('数据库文件校验和与清单不一致（归档可能损坏）');

  const tmpDir = fs.mkdtempSync(path.join(tmpRoot(), 'perfi-verify-'));
  const dbFile = path.join(tmpDir, 'perfi.db');
  let db: DatabaseSync | null = null;
  try {
    fs.writeFileSync(dbFile, dbData);
    db = openDb(dbFile);
    const integrity = integrityOf(db);
    if (integrity !== 'ok') errors.push(`数据库完整性检查未通过：${integrity}`);
    const schemaVersion = schemaVersionOf(db);
    if (schemaVersion !== String(manifest.schemaVersion)) errors.push(`数据库 schema 版本不一致：归档 ${schemaVersion}，清单 ${manifest.schemaVersion}`);
    const counts = tableCounts(db);
    for (const [k, v] of Object.entries(manifest.counts)) {
      if (k in counts && counts[k] !== v) errors.push(`数据表 ${k} 数量不一致：归档 ${counts[k]}，清单 ${v}`);
    }
    const checks = outboxChecks(db);
    if (checks.pendingJobs !== manifest.checks.pendingJobs) errors.push('待执行任务数与清单不一致');
    if (checks.pendingOutbox !== manifest.checks.pendingOutbox) errors.push('待发送通知数与清单不一致');
    if (checks.failedOutbox !== manifest.checks.failedOutbox) errors.push('发送失败通知数与清单不一致');
    if (checks.activeVoiceTemplates !== manifest.checks.activeVoiceTemplates) errors.push('有效声纹模板数与清单不一致');

    // Referenced files: material uploads, evidence attachments, voice sample files.
    for (const rel of referencedStoredPaths(db)) {
      if (!entries[rel]) errors.push(`数据库引用的文件未包含在归档中：${rel}`);
    }
    // Permissions sanity: there must be at least one enabled administrator to log in and manage the restored instance.
    if (hasTable(db, 'users')) {
      const totalUsers = countRows(db, 'users');
      const activeAdmins = queryScalar(db, 'SELECT COUNT(*) AS c FROM users WHERE is_admin = 1 AND active = 1');
      const activeUsers = queryScalar(db, 'SELECT COUNT(*) AS c FROM users WHERE active = 1');
      if (totalUsers > 0 && activeAdmins === 0) errors.push('归档中没有启用状态的管理员账号，恢复后将无法登录管理');
      else if (activeAdmins > 0) warnings.push(`权限核对：启用管理员 ${activeAdmins} 人，启用成员 ${activeUsers} 人`);
    }
    if (checks.pendingJobs > 0) warnings.push(`存在 ${checks.pendingJobs} 个待执行后台任务（恢复并启动服务后会继续处理）`);
    if (checks.pendingOutbox > 0) warnings.push(`存在 ${checks.pendingOutbox} 条待发送通知（启动后会按事项最新状态发送或取消）`);
    if (checks.failedOutbox > 0) warnings.push(`存在 ${checks.failedOutbox} 条发送失败通知（可在后台「发送记录」中重试）`);
  } catch (e) {
    errors.push(`校验数据库失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return { errors, warnings, uploadPaths };
}

function verifyArchive(archivePath: string): { result: VerifyResult; entries?: Record<string, Uint8Array> } {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!fs.existsSync(archivePath)) {
    return { result: { ok: false, errors: [`备份文件不存在：${archivePath}`], warnings } };
  }
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(new Uint8Array(fs.readFileSync(archivePath)));
  } catch (e) {
    return { result: { ok: false, errors: [`无法读取备份归档（不是有效的 zip 或已损坏）：${e instanceof Error ? e.message : String(e)}`], warnings } };
  }
  const manifestData = entries['manifest.json'];
  if (!manifestData) return { result: { ok: false, errors: ['归档中缺少 manifest.json'], warnings }, entries };
  let manifest: Manifest;
  try {
    manifest = JSON.parse(Buffer.from(manifestData).toString('utf8')) as Manifest;
  } catch {
    return { result: { ok: false, errors: ['manifest.json 不是有效的 JSON'], warnings }, entries };
  }
  if (manifest.format !== BACKUP_FORMAT) errors.push(`不支持的备份格式：${manifest.format}`);
  if (manifest.formatVersion > BACKUP_FORMAT_VERSION) errors.push(`备份格式版本 ${manifest.formatVersion} 高于当前支持版本 ${BACKUP_FORMAT_VERSION}`);
  if (!Array.isArray(manifest.uploads)) errors.push('manifest.uploads 缺失或格式错误');
  if (errors.length > 0) return { result: { ok: false, errors, warnings }, entries };
  const check = checkArchiveText(entries, manifest);
  errors.push(...check.errors);
  warnings.push(...check.warnings);
  return { result: { ok: errors.length === 0, errors, warnings, manifest }, entries };
}

function cmdBackup(args: CliArgs): number {
  const dataDir = resolveDataDir(args.dataDir);
  const dbFile = path.join(dataDir, 'perfi.db');
  if (!fs.existsSync(dbFile)) {
    console.error(`未找到数据库：${dbFile}（请确认数据目录是否正确）`);
    return 1;
  }
  const backupDir = path.join(dataDir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const outFile = args.out ? path.resolve(args.out) : path.join(backupDir, `perfi-backup-${timestamp()}.zip`);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(tmpRoot(), 'perfi-backup-'));
  const snapshot = path.join(tmpDir, 'perfi.db');
  try {
    // VACUUM INTO produces a transactionally consistent snapshot even while the service is running.
    const src = openDb(dbFile);
    try {
      src.exec(`VACUUM INTO ${sqlStr(snapshot)}`);
    } finally {
      src.close();
    }
    const dbData = fs.readFileSync(snapshot);
    const snapDb = openDb(snapshot);
    let integrity: string;
    let schemaVersion: string;
    let counts: Record<string, number>;
    let checks: Manifest['checks'];
    let referenced: string[];
    try {
      integrity = integrityOf(snapDb);
      if (integrity !== 'ok') throw new Error(`快照完整性检查失败：${integrity}`);
      schemaVersion = schemaVersionOf(snapDb);
      counts = tableCounts(snapDb);
      checks = outboxChecks(snapDb);
      referenced = referencedStoredPaths(snapDb);
    } finally {
      snapDb.close();
    }

    const entries: Record<string, Uint8Array> = {};
    entries['perfi.db'] = new Uint8Array(dbData);

    const uploadsRoot = path.join(dataDir, 'uploads');
    const uploads: UploadEntry[] = [];
    let uploadsBytes = 0;
    for (const rel of walkFiles(uploadsRoot)) {
      const buf = fs.readFileSync(path.join(uploadsRoot, rel));
      const archivePath = `uploads/${rel}`;
      entries[archivePath] = new Uint8Array(buf);
      uploads.push({ path: archivePath, size: buf.length, sha256: sha256(buf) });
      uploadsBytes += buf.length;
    }
    for (const rel of referenced) {
      if (!entries[rel]) {
        console.warn(`警告：数据库引用了文件 ${rel}，但数据目录中不存在该文件（备份中不会有它）。`);
      }
    }

    let includesMasterKey = false;
    if (!args.noKey) {
      const keyPath = masterKeyPathFor(dataDir);
      if (fs.existsSync(keyPath)) {
        entries['master.secret'] = new Uint8Array(fs.readFileSync(keyPath));
        includesMasterKey = true;
      } else {
        console.warn(`警告：未找到主密钥文件 ${keyPath}；备份将不包含主密钥，恢复后 API Key、邮箱密码等加密配置与声纹模板无法解密。`);
      }
    }

    const manifest: Manifest = {
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      appVersion: APP_VERSION,
      schemaVersion,
      createdAt: new Date().toISOString(),
      includesMasterKey,
      dbFile: 'perfi.db',
      dbSha256: sha256(new Uint8Array(dbData)),
      uploads,
      totals: { uploads: uploads.length, uploadsBytes },
      counts,
      checks,
    };
    entries['manifest.json'] = new Uint8Array(Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));

    const zipped = zipSync(entries, { level: 6 });
    fs.writeFileSync(outFile, Buffer.from(zipped));
    const size = fs.statSync(outFile).size;
    console.log('备份完成');
    console.log(`  备份文件：${outFile}`);
    console.log(`  大小：${(size / 1024).toFixed(1)} KB`);
    console.log(`  数据库一致性：${integrity}（schema v${schemaVersion}）`);
    console.log(`  数据：成员 ${counts.users}、团队 ${counts.teams}、会议 ${counts.meetings}、资料 ${counts.materials}、候选 ${counts.candidates}、事项 ${counts.items}、提交 ${counts.submissions}`);
    console.log(`  附件：${uploads.length} 个文件，共 ${(uploadsBytes / 1024).toFixed(1)} KB`);
    console.log(`  待执行任务：${checks.pendingJobs}；待发送通知：${checks.pendingOutbox}；发送失败：${checks.failedOutbox}；有效声纹模板：${checks.activeVoiceTemplates}`);
    console.log(`  包含主密钥：${includesMasterKey ? '是（归档含敏感密钥，请妥善保管）' : '否（恢复时需用 --key 提供原主密钥）'}`);
    console.log(`  校验命令：npm run verify-backup -- "${outFile}"`);
    return 0;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function cmdVerify(args: CliArgs): number {
  const archive = args.positional[0];
  if (!archive) {
    console.error('用法：verify <备份文件.zip>');
    return 1;
  }
  const archivePath = path.resolve(archive);
  const { result } = verifyArchive(archivePath);
  console.log(`校验备份：${archivePath}`);
  if (result.manifest) {
    const m = result.manifest;
    console.log(`  格式：${m.format} v${m.formatVersion} · 创建于 ${m.createdAt} · schema v${m.schemaVersion}`);
    console.log(`  数据：成员 ${m.counts.users ?? 0}、会议 ${m.counts.meetings ?? 0}、事项 ${m.counts.items ?? 0}、提交 ${m.counts.submissions ?? 0}、附件 ${m.totals.uploads} 个`);
    console.log(`  待执行任务 ${m.checks.pendingJobs}、待发送通知 ${m.checks.pendingOutbox}、发送失败 ${m.checks.failedOutbox}`);
  }
  for (const w of result.warnings) console.log(`  [信息] ${w}`);
  if (result.ok) {
    console.log('校验结果：通过（数据库完整、附件与清单校验和一致、无越权/缺失引用）');
    return 0;
  }
  console.log('校验结果：未通过');
  for (const e of result.errors) console.log(`  [错误] ${e}`);
  return 1;
}

interface PostRestoreResult {
  errors: string[];
  warnings: string[];
  lines: string[];
}

function postRestoreChecks(dataDir: string): PostRestoreResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const lines: string[] = [];
  const dbFile = path.join(dataDir, 'perfi.db');
  const db = openDb(dbFile);
  try {
    const integrity = integrityOf(db);
    if (integrity !== 'ok') errors.push(`恢复后的数据库完整性检查失败：${integrity}`);
    const schemaVersion = schemaVersionOf(db);
    const counts = tableCounts(db);
    const checks = outboxChecks(db);
    lines.push(`数据库：完整性 ${integrity}，schema v${schemaVersion}`);
    lines.push(`数据：成员 ${counts.users}、团队 ${counts.teams}、会议 ${counts.meetings}、资料 ${counts.materials}、候选 ${counts.candidates}、事项 ${counts.items}、提交 ${counts.submissions}`);
    const admins = queryScalar(db, 'SELECT COUNT(*) AS c FROM users WHERE is_admin = 1 AND active = 1');
    const activeUsers = queryScalar(db, 'SELECT COUNT(*) AS c FROM users WHERE active = 1');
    if (counts.users > 0 && admins === 0) errors.push('恢复后没有启用状态的管理员账号，无法登录管理');
    lines.push(`权限：启用管理员 ${admins} 人，启用成员 ${activeUsers} 人`);
    // Verify every database-referenced stored file exists on disk and stays inside the data directory.
    const referenced = referencedStoredPaths(db);
    let missing = 0;
    for (const rel of referenced) {
      const abs = path.resolve(dataDir, rel);
      if (!abs.startsWith(path.resolve(dataDir) + path.sep)) {
        errors.push(`文件路径越出数据目录：${rel}`);
        continue;
      }
      if (!fs.existsSync(abs)) {
        errors.push(`缺少被数据库引用的文件：${rel}`);
        missing += 1;
      }
    }
    lines.push(`文件引用：${referenced.length} 个，缺失 ${missing} 个`);
    if (checks.pendingJobs > 0) {
      const jobs = db.prepare("SELECT type, COUNT(*) AS c FROM background_jobs WHERE status IN ('pending','running') GROUP BY type").all() as unknown as { type: string; c: number }[];
      lines.push(`待执行任务：${checks.pendingJobs} 个（${jobs.map((j) => `${j.type} ${j.c}`).join('、')}）——启动服务后自动恢复处理`);
    } else {
      lines.push('待执行任务：0 个');
    }
    lines.push(`待发送通知：${checks.pendingOutbox} 条；发送失败：${checks.failedOutbox} 条；有效声纹模板：${checks.activeVoiceTemplates} 个`);
    if (checks.pendingOutbox > 0) warnings.push('恢复后有未发出的通知，服务启动后会按事项最新状态补发或取消过期提醒');
    if (checks.failedOutbox > 0) warnings.push('恢复后有发送失败的通知，可在后台「发送记录」中查看并重试');
  } catch (e) {
    errors.push(`恢复后核对失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    db.close();
  }
  const keyPath = path.join(dataDir, 'master.secret');
  if (fs.existsSync(keyPath)) {
    try {
      const mode = fs.statSync(keyPath).mode & 0o777;
      lines.push(`主密钥文件：已存在（权限 ${mode.toString(8)}）`);
      if ((mode & 0o077) !== 0) warnings.push(`主密钥文件权限为 ${mode.toString(8)}，建议执行 chmod 600 ${keyPath}`);
    } catch {
      // ignore stat failure
    }
  } else {
    errors.push('恢复后缺少主密钥文件 master.secret，已保存的密钥配置与声纹模板将无法解密');
  }
  return { errors, warnings, lines };
}

function cmdRestore(args: CliArgs): number {
  const archive = args.positional[0];
  if (!archive) {
    console.error('用法：restore <备份文件.zip> [--data-dir <目标数据目录>] [--force] [--key <主密钥文件>]');
    return 1;
  }
  const archivePath = path.resolve(archive);
  const { result, entries } = verifyArchive(archivePath);
  if (!result.ok || !result.manifest || !entries) {
    console.error('恢复中止：备份校验未通过');
    for (const e of result.errors) console.error(`  [错误] ${e}`);
    return 1;
  }
  const manifest = result.manifest;
  const targetDir = resolveDataDir(args.dataDir);
  const existing = fs.existsSync(targetDir) ? fs.readdirSync(targetDir) : [];
  let rotatedDir: string | null = null;
  if (existing.length > 0) {
    if (!args.force) {
      console.error(`恢复中止：目标数据目录已有文件：${targetDir}`);
      console.error('请先停止 Perfi 服务并备份/移走原目录，或加 --force（会先把现有目录改名为 *.pre-restore-<时间> 再恢复）。');
      return 1;
    }
    rotatedDir = `${targetDir}.pre-restore-${timestamp()}`;
    fs.renameSync(targetDir, rotatedDir);
    console.log(`原数据目录已改名保留：${rotatedDir}`);
  }

  let keyData: Buffer | null = null;
  if (manifest.includesMasterKey && entries['master.secret']) {
    keyData = Buffer.from(entries['master.secret']);
  }
  if (args.key) {
    const kp = path.resolve(args.key);
    if (!fs.existsSync(kp)) {
      console.error(`恢复中止：找不到 --key 指定的主密钥文件 ${kp}`);
      if (rotatedDir) fs.renameSync(rotatedDir, targetDir);
      return 1;
    }
    keyData = fs.readFileSync(kp);
  }
  if (!keyData || keyData.length === 0) {
    console.error('恢复中止：备份未包含主密钥，请用 --key <原 master.secret 文件> 提供主密钥');
    if (rotatedDir) fs.renameSync(rotatedDir, targetDir);
    return 1;
  }

  const stage = `${targetDir}.restore-stage-${timestamp()}`;
  fs.mkdirSync(stage, { recursive: true });
  try {
    for (const [name, data] of Object.entries(entries)) {
      if (name === 'manifest.json') continue;
      if (name === 'master.secret') continue;
      const rel = name.replace(/\\/g, '/');
      if (rel.startsWith('/') || rel.split('/').includes('..')) throw new Error(`归档包含不安全的路径：${name}`);
      const abs = path.join(stage, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, Buffer.from(data));
    }
    fs.writeFileSync(path.join(stage, 'master.secret'), keyData);
    try {
      fs.chmodSync(path.join(stage, 'master.secret'), 0o600);
    } catch {
      // ignore chmod failures on filesystems without POSIX permissions
    }
    fs.mkdirSync(path.join(stage, 'backups'), { recursive: true });

    const post = postRestoreChecks(stage);
    for (const l of post.lines) console.log(`  ${l}`);
    for (const w of post.warnings) console.log(`  [信息] ${w}`);
    if (post.errors.length > 0) {
      console.error('恢复后核对未通过：');
      for (const e of post.errors) console.error(`  [错误] ${e}`);
      throw new Error('post-restore check failed');
    }
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    fs.renameSync(stage, targetDir);
    console.log('恢复完成');
    console.log(`  数据目录：${targetDir}`);
    console.log(`  来源备份：${archivePath}（创建于 ${manifest.createdAt}，schema v${manifest.schemaVersion}）`);
    if (rotatedDir) console.log(`  原数据已保留在：${rotatedDir}（确认恢复无误后可自行归档或删除）`);
    if (post.warnings.length > 0) {
      console.log('  提示：');
      for (const w of post.warnings) console.log(`   - ${w}`);
    }
    console.log('  请确认 Perfi 服务已停止后再用该数据目录启动；启动后后台任务与待发通知会自动恢复处理。');
    return 0;
  } catch (e) {
    fs.rmSync(stage, { recursive: true, force: true });
    if (rotatedDir) {
      try {
        if (!fs.existsSync(targetDir)) fs.renameSync(rotatedDir, targetDir);
      } catch {
        // keep rotated dir path for manual recovery
      }
    }
    console.error(`恢复失败：${e instanceof Error ? e.message : String(e)}`);
    if (rotatedDir) console.error(`原数据目录仍保留在：${rotatedDir}`);
    return 1;
  }
}

function printHelp(): void {
  console.log(`Perfi 运维命令

用法：
  backup   [--data-dir <目录>] [--out <备份.zip>] [--no-key]
      对数据库做一致性快照（VACUUM INTO）并打包 uploads 附件与主密钥，生成 zip 备份。
      默认输出到 <dataDir>/backups/perfi-backup-<时间>.zip。可在服务运行时执行。

  verify   <备份.zip>
      校验备份：manifest、数据库完整性、schema 版本与数据量、附件与数据库引用文件、
      权限（启用管理员）与待执行任务/待发通知数量。

  restore  <备份.zip> [--data-dir <目标目录>] [--force] [--key <master.secret>]
      先校验备份，再恢复到目标数据目录（请先停止服务）。目标目录非空时必须加 --force，
      原目录会改名为 *.pre-restore-<时间> 保留。恢复后再次核对文件、权限、待执行任务与待发通知。

环境变量：PERFI_DATA_DIR / PERFI_MASTER_KEY_PATH / PERFI_TMP_DIR
示例：
  npm run backup
  npm run verify-backup -- data/backups/perfi-backup-20261223-091500.zip
  npm run restore -- data/backups/perfi-backup-20261223-091500.zip --data-dir data-restored`);
}

function main(): number {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  try {
    switch (args.cmd) {
      case 'backup':
        return cmdBackup(args);
      case 'verify':
        return cmdVerify(args);
      case 'restore':
        return cmdRestore(args);
      case 'help':
      case '--help':
      case '-h':
        printHelp();
        return 0;
      default:
        console.error(`未知命令：${args.cmd}`);
        printHelp();
        return 1;
    }
  } catch (e) {
    console.error(`执行失败：${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

process.exitCode = main();
