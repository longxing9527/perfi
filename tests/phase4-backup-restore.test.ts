import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync, zipSync } from 'fflate';
import {
  ROOT,
  TMP_ROOT,
  bootstrap,
  createMeeting,
  expectStatus,
  ok,
  removeDir,
  startServer,
  submitEvidence,
  uploadMinutes,
} from './helpers.ts';
import type { Fixture } from './helpers.ts';

function runCli(args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'server/src/cli.ts'), ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      PERFI_TMP_DIR: TMP_ROOT,
      PERFI_DATA_DIR: '',
      PERFI_MASTER_KEY_PATH: '',
    },
    encoding: 'utf8',
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function walkFiles(dir: string, rel = ''): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...walkFiles(path.join(dir, ent.name), r));
    else if (ent.isFile()) out.push(r);
  }
  return out.sort();
}

function zipBuffer(entries: Record<string, Uint8Array>): Buffer {
  return Buffer.from(zipSync(entries, { level: 6 }));
}

function readZip(file: string): Record<string, Uint8Array> {
  return unzipSync(new Uint8Array(fs.readFileSync(file)));
}

test('阶段4：一致性备份、校验、篡改/缺文件拦截、恢复核对与失败回滚、--no-key/--key、--force 轮换、恢复后可登录与任务补发', async () => {
  const fx: Fixture = await bootstrap({ users: [{ username: 'lilei', displayName: '李雷' }] });
  const cleanup: string[] = [fx.dataDir];
  try {
    const lilei = fx.members['李雷'];
    const adminId = fx.adminUser.id;

    // ---------- 准备真实数据：纪要、已办结事项与附件、加密配置、待执行任务、待发通知 ----------
    const meeting = await createMeeting(fx.admin, { title: '备份恢复演练会议', participantIds: [lilei.id] });
    const minutesA = '请李雷负责整理报价单，2026-03-14前提交，验收标准：提交报价单。';
    const matA = await uploadMinutes(fx.admin, meeting.id, '纪要A.txt', minutesA);
    await fx.server.drain();
    await fx.server.drain();

    const detail1 = ok(await fx.admin.get(`/api/meetings/${meeting.id}`));
    const cand = detail1.candidates.find((c: any) => String(c.requirement).includes('报价单'));
    assert.ok(cand, '纪要 A 应提取出报价单候选');
    const itemId = ok(await fx.admin.post(`/api/candidates/${cand.id}/publish`, {})).itemId;
    const evidenceText = '报价单金额：12000 元，含税。';
    await submitEvidence(lilei.client, itemId, '已提交报价单', [{ name: '报价单.txt', content: evidenceText, type: 'text/plain' }]);
    await fx.server.drain();
    await fx.server.drain();
    const doneDetail = ok(await fx.admin.get(`/api/items/${itemId}`));
    assert.equal(doneDetail.item.status, 'done', '提交证据后应自动办结');
    const evidenceId = doneDetail.submissions[0].evidence.find((e: any) => e.kind === 'file').id;
    assert.ok(evidenceId);

    // 加密配置：webhook secret（密文存库，依赖 master.secret 解密）
    ok(await fx.admin.put('/api/admin/settings/webhook', {
      enabled: false,
      url: 'http://127.0.0.1:9/hook',
      secret: 'whs-backup-secret',
      timeoutMs: 2000,
    }));
    const settingsBefore = ok(await fx.admin.get('/api/admin/settings')).settings;
    assert.equal(settingsBefore.webhook.secretConfigured, true);

    // 待执行任务：上传第二份纪要但不处理
    const minutesB = '请李雷负责联系供应商，2026-03-13前完成，验收标准：提供供应商确认函。';
    await uploadMinutes(fx.admin, meeting.id, '纪要B.txt', minutesB);
    // 待发送通知：手工入队一条站内提醒，验证恢复后补发
    fx.server.app.core.notifications.enqueue({
      eventType: 'published',
      itemId,
      recipientUserId: lilei.id,
      recipientRole: 'owner',
      version: 'backup-pending',
      title: '待发送通知（恢复演练）',
      body: '恢复后补发该通知',
      link: `/items/${itemId}`,
      channels: ['inapp'],
    });

    const sourceUploads = walkFiles(path.join(fx.dataDir, 'uploads'));
    assert.ok(sourceUploads.length >= 3, '应有资料与证据附件');
    const sourceMasterKey = fs.readFileSync(path.join(fx.dataDir, 'master.secret'));

    // ---------- 备份 ----------
    const workDir = path.join(fx.dataDir, 'backup-test-out');
    const backupPath = path.join(workDir, 'backup.zip');
    const bk = runCli(['backup', '--data-dir', fx.dataDir, '--out', backupPath]);
    assert.equal(bk.status, 0, `备份失败：${bk.stderr}\n${bk.stdout}`);
    assert.match(bk.stdout, /备份完成/);
    assert.match(bk.stdout, /数据库一致性：ok/);
    assert.match(bk.stdout, /包含主密钥：是/);
    assert.ok(fs.existsSync(backupPath));

    const entries = readZip(backupPath);
    const manifest = JSON.parse(Buffer.from(entries['manifest.json']).toString('utf8'));
    assert.equal(manifest.format, 'perfi-backup');
    assert.equal(manifest.formatVersion, 1);
    assert.equal(manifest.includesMasterKey, true);
    assert.ok(entries['perfi.db'], '归档应包含数据库快照');
    assert.ok(entries['master.secret'], '归档应包含主密钥');
    assert.equal(Buffer.compare(Buffer.from(entries['master.secret']), sourceMasterKey), 0);
    assert.equal(manifest.counts.items, 1);
    assert.equal(manifest.counts.submissions, 1);
    assert.equal(manifest.counts.materials, 2);
    assert.equal(manifest.totals.uploads, manifest.uploads.length);
    assert.ok(manifest.uploads.length >= 3);
    assert.ok(manifest.checks.pendingJobs >= 1, '待执行任务数应大于 0');
    assert.ok(manifest.checks.pendingOutbox >= 1, '待发送通知数应大于 0');
    for (const u of manifest.uploads) {
      assert.ok(entries[u.path], `归档缺少附件 ${u.path}`);
      assert.equal(entries[u.path].length, u.size);
      const actualFiles = sourceUploads.filter((f) => `uploads/${f}` === u.path);
      assert.equal(actualFiles.length, 1, `附件 ${u.path} 应来自数据目录 uploads`);
    }
    // 附件文件数量与归档清单一致
    for (const rel of sourceUploads) {
      assert.ok(entries[`uploads/${rel}`], `归档缺少上传文件 uploads/${rel}`);
    }

    // ---------- 校验通过 ----------
    const verified = runCli(['verify', backupPath]);
    assert.equal(verified.status, 0, `校验失败：${verified.stderr}\n${verified.stdout}`);
    assert.match(verified.stdout, /校验结果：通过/);
    assert.match(verified.stdout, /权限核对：启用管理员 1 人/);
    assert.match(verified.stdout, /待执行后台任务/);
    assert.match(verified.stdout, /待发送通知/);

    const verifyMissingArg = runCli(['verify', path.join(workDir, 'nope.zip')]);
    assert.equal(verifyMissingArg.status, 1);
    assert.match(verifyMissingArg.stdout, /校验结果：未通过/);
    assert.match(verifyMissingArg.stdout, /备份文件不存在/);

    // ---------- 篡改附件大小/校验和 → 校验与恢复均拦截 ----------
    const tamperedPath = path.join(workDir, 'tampered.zip');
    const tamperedEntries: Record<string, Uint8Array> = { ...entries };
    const firstUpload = manifest.uploads[0].path;
    tamperedEntries[firstUpload] = new Uint8Array(Buffer.concat([Buffer.from(entries[firstUpload]), Buffer.from('tamper')]));
    fs.writeFileSync(tamperedPath, zipBuffer(tamperedEntries));
    const verifyTampered = runCli(['verify', tamperedPath]);
    assert.equal(verifyTampered.status, 1);
    assert.match(verifyTampered.stdout, /校验结果：未通过/);
    assert.match(verifyTampered.stdout, /附件大小不一致/);
    assert.match(verifyTampered.stdout, /附件校验和不一致/);

    // 缺少归档附件 → 校验失败且恢复中止、不创建目标目录
    const missingPath = path.join(workDir, 'missing-upload.zip');
    const missingEntries: Record<string, Uint8Array> = {};
    for (const [k, v] of Object.entries(entries)) {
      if (k !== firstUpload) missingEntries[k] = v;
    }
    fs.writeFileSync(missingPath, zipBuffer(missingEntries));
    const verifyMissing = runCli(['verify', missingPath]);
    assert.equal(verifyMissing.status, 1);
    assert.match(verifyMissing.stdout, /缺少附件文件/);
    const missingTargetParent = fs.mkdtempSync(path.join(TMP_ROOT, 'restore-missing-'));
    cleanup.push(missingTargetParent);
    const missingTarget = path.join(missingTargetParent, 'data');
    const restoreMissing = runCli(['restore', missingPath, '--data-dir', missingTarget]);
    assert.equal(restoreMissing.status, 1);
    assert.match(restoreMissing.stderr, /恢复中止：备份校验未通过/);
    assert.equal(fs.existsSync(missingTarget), false, '校验失败时不得创建目标目录');

    // ---------- 目标目录非空且未加 --force → 中止并保留原文件 ----------
    const nonEmptyParent = fs.mkdtempSync(path.join(TMP_ROOT, 'restore-nonempty-'));
    cleanup.push(nonEmptyParent);
    const nonEmptyDir = path.join(nonEmptyParent, 'data');
    fs.mkdirSync(nonEmptyDir, { recursive: true });
    fs.writeFileSync(path.join(nonEmptyDir, 'keep.txt'), 'original');
    const restoreNoForce = runCli(['restore', backupPath, '--data-dir', nonEmptyDir]);
    assert.equal(restoreNoForce.status, 1);
    assert.match(restoreNoForce.stderr, /恢复中止：目标数据目录已有文件/);
    assert.equal(fs.readFileSync(path.join(nonEmptyDir, 'keep.txt'), 'utf8'), 'original');
    assert.equal(fs.existsSync(path.join(nonEmptyDir, 'perfi.db')), false);

    // ---------- 恢复到全新目录：校验、文件引用、权限、待执行任务、主密钥权限 ----------
    const restoredParent = fs.mkdtempSync(path.join(TMP_ROOT, 'restore-fresh-'));
    cleanup.push(restoredParent);
    const restoredDir = path.join(restoredParent, 'data');
    const restored = runCli(['restore', backupPath, '--data-dir', restoredDir]);
    assert.equal(restored.status, 0, `恢复失败：${restored.stderr}\n${restored.stdout}`);
    assert.match(restored.stdout, /数据库：完整性 ok/);
    assert.match(restored.stdout, /文件引用：\d+ 个，缺失 0 个/);
    assert.match(restored.stdout, /权限：启用管理员 1 人，启用成员 2 人/);
    assert.match(restored.stdout, /待执行任务：\d+ 个/);
    assert.match(restored.stdout, /主密钥文件：已存在（权限 600）/);
    assert.match(restored.stdout, /恢复完成/);

    assert.ok(fs.existsSync(path.join(restoredDir, 'perfi.db')));
    assert.ok(fs.existsSync(path.join(restoredDir, 'backups')));
    const restoredKeyPath = path.join(restoredDir, 'master.secret');
    assert.equal(fs.statSync(restoredKeyPath).mode & 0o777, 0o600, '恢复后主密钥权限应为 0600');
    assert.equal(Buffer.compare(fs.readFileSync(restoredKeyPath), sourceMasterKey), 0);
    for (const u of manifest.uploads) {
      const abs = path.join(restoredDir, u.path);
      assert.ok(fs.existsSync(abs), `恢复后缺少附件 ${u.path}`);
      assert.equal(fs.statSync(abs).size, u.size);
    }

    // ---------- 用恢复后的数据目录启动服务：可登录、数据/附件可读、密钥可解密、任务与通知续跑 ----------
    const srv2 = await startServer({ dataDir: restoredDir });
    try {
      const admin2 = srv2.client();
      const loginRes = await admin2.post('/api/auth/login', { username: 'zhangmin', password: 'admin-pass-123' });
      ok(loginRes);
      assert.equal(loginRes.json.user.id, adminId);
      const lilei2 = srv2.client();
      ok(await lilei2.post('/api/auth/login', { username: 'lilei', password: 'member-pass-123' }));

      // 事项、提交、证据与附件可读
      const item2 = ok(await admin2.get(`/api/items/${itemId}`));
      assert.match(item2.item.title, /整理报价单/);
      assert.equal(item2.item.status, 'done');
      assert.equal(item2.submissions.length, 1);
      assert.equal(item2.submissions[0].status, 'accepted');
      const ev2 = item2.submissions[0].evidence.find((e: any) => e.kind === 'file');
      assert.ok(ev2 && ev2.id);
      const evDl = await admin2.get(`/api/evidence/${ev2.id}/download`);
      assert.equal(evDl.status, 200);
      assert.equal(evDl.buffer.toString('utf8'), evidenceText);

      const meeting2 = ok(await admin2.get(`/api/meetings/${meeting.id}`));
      assert.equal(meeting2.materials.length, 2);
      const matA2 = meeting2.materials.find((m: any) => m.originalFilename === '纪要A.txt');
      assert.ok(matA2);
      const matDl = await admin2.get(`/api/materials/${matA2.id}/file`);
      assert.equal(matDl.status, 200);
      assert.equal(matDl.buffer.toString('utf8'), minutesA);

      // 加密配置依赖恢复的主密钥可正确解密
      const settings2 = ok(await admin2.get('/api/admin/settings')).settings;
      assert.equal(settings2.webhook.secretConfigured, true);
      assert.equal(settings2.webhook.url, 'http://127.0.0.1:9/hook');
      assert.equal(settings2.webhook.secret, undefined, '接口不回显明文密钥');
      const wh2 = srv2.app.core.settings.getWebhook();
      assert.equal(srv2.app.core.secretBox.decrypt(wh2.secretEnc), 'whs-backup-secret');

      // 恢复后的待执行任务与待发送通知
      const beforeDrain = ok(await admin2.get('/api/admin/summary')).counts;
      assert.ok(beforeDrain.pendingJobs >= 1, '恢复后应恢复待执行后台任务');
      assert.ok(beforeDrain.pendingOutbox >= 1, '恢复后应保留待发送通知');
      await srv2.drain();
      await srv2.drain();

      const meetingAfter = ok(await admin2.get(`/api/meetings/${meeting.id}`));
      const matBAfter = meetingAfter.materials.find((m: any) => m.originalFilename === '纪要B.txt');
      assert.equal(matBAfter.status, 'ready');
      assert.equal(meetingAfter.materials.length, 2);
      assert.ok(meetingAfter.candidates.some((c: any) => String(c.requirement).includes('供应商')), '待执行提取任务应继续产出候选');
      assert.equal(meetingAfter.publishedItems.length, 1);
      const afterDrain = ok(await admin2.get('/api/admin/summary')).counts;
      assert.equal(afterDrain.pendingJobs, 0);
      assert.equal(afterDrain.pendingOutbox, 0);
      // 待发通知补发为站内通知
      const lileiNotes = ok(await lilei2.get('/api/notifications')).notifications;
      assert.ok(lileiNotes.some((n: any) => String(n.title).includes('待发送通知（恢复演练）')), '恢复后应补发待发送通知');
    } finally {
      await srv2.close();
    }

    // ---------- --force：失败时回滚保留原数据；成功时原目录改名保留 ----------
    // 先在 restoredDir 上模拟失败恢复（--no-key 备份无主密钥且未提供 --key）
    const nokeyPath = path.join(workDir, 'nokey.zip');
    const bkNoKey = runCli(['backup', '--data-dir', fx.dataDir, '--out', nokeyPath, '--no-key']);
    assert.equal(bkNoKey.status, 0, `--no-key 备份失败：${bkNoKey.stderr}`);
    assert.match(bkNoKey.stdout, /包含主密钥：否/);
    const nokeyEntries = readZip(nokeyPath);
    const nokeyManifest = JSON.parse(Buffer.from(nokeyEntries['manifest.json']).toString('utf8'));
    assert.equal(nokeyManifest.includesMasterKey, false);
    assert.equal(nokeyEntries['master.secret'], undefined, '--no-key 备份不得包含主密钥');
    const verifyNoKey = runCli(['verify', nokeyPath]);
    assert.equal(verifyNoKey.status, 0, verifyNoKey.stdout);
    assert.match(verifyNoKey.stdout, /校验结果：通过/);

    const parentBase = path.basename(restoredDir);
    const preRestoreDirs = (): string[] =>
      fs.readdirSync(restoredParent).filter((n) => n.startsWith(`${parentBase}.pre-restore-`)).sort();
    fs.writeFileSync(path.join(restoredDir, 'ROLLBACK-MARKER.txt'), 'keep-on-failure');
    const preBefore = preRestoreDirs();
    const failedForce = runCli(['restore', nokeyPath, '--data-dir', restoredDir, '--force']);
    assert.equal(failedForce.status, 1);
    assert.match(failedForce.stderr, /恢复中止：备份未包含主密钥/);
    assert.equal(fs.readFileSync(path.join(restoredDir, 'ROLLBACK-MARKER.txt'), 'utf8'), 'keep-on-failure', '失败后原数据应回滚保留');
    assert.ok(fs.existsSync(path.join(restoredDir, 'perfi.db')));
    assert.deepEqual(preRestoreDirs(), preBefore, '失败后不应残留轮换目录');

    // 成功 --force：原目录改名 *.pre-restore-<时间> 保留，新数据恢复到目标目录
    fs.writeFileSync(path.join(restoredDir, 'OLD-MARKER.txt'), 'old-data');
    const forced = runCli(['restore', backupPath, '--data-dir', restoredDir, '--force']);
    assert.equal(forced.status, 0, `--force 恢复失败：${forced.stderr}\n${forced.stdout}`);
    assert.match(forced.stdout, /原数据目录已改名保留：/);
    assert.match(forced.stdout, /恢复完成/);
    const preAfter = preRestoreDirs();
    assert.equal(preAfter.length, 1);
    const rotatedDir = path.join(restoredParent, preAfter[0]);
    assert.equal(fs.readFileSync(path.join(rotatedDir, 'OLD-MARKER.txt'), 'utf8'), 'old-data');
    assert.equal(fs.existsSync(path.join(rotatedDir, 'perfi.db')), true);
    assert.equal(fs.existsSync(path.join(restoredDir, 'OLD-MARKER.txt')), false);
    assert.ok(fs.existsSync(path.join(restoredDir, 'perfi.db')));
    assert.equal(fs.statSync(path.join(restoredDir, 'master.secret')).mode & 0o777, 0o600);

    // ---------- --no-key 恢复：无 --key 必须中止；提供 --key 后密钥配置可解密 ----------
    const nkParent = fs.mkdtempSync(path.join(TMP_ROOT, 'restore-key-'));
    cleanup.push(nkParent);
    const noKeyTarget = path.join(nkParent, 'data');
    const restoreNoKey = runCli(['restore', nokeyPath, '--data-dir', noKeyTarget]);
    assert.equal(restoreNoKey.status, 1);
    assert.match(restoreNoKey.stderr, /恢复中止：备份未包含主密钥/);
    assert.equal(fs.existsSync(noKeyTarget), false);

    const restoreWithKey = runCli(['restore', nokeyPath, '--data-dir', noKeyTarget, '--key', path.join(fx.dataDir, 'master.secret')]);
    assert.equal(restoreWithKey.status, 0, `带 --key 恢复失败：${restoreWithKey.stderr}\n${restoreWithKey.stdout}`);
    assert.match(restoreWithKey.stdout, /恢复完成/);
    const nkKeyPath = path.join(noKeyTarget, 'master.secret');
    assert.equal(Buffer.compare(fs.readFileSync(nkKeyPath), sourceMasterKey), 0);
    assert.equal(fs.statSync(nkKeyPath).mode & 0o777, 0o600);

    const srv3 = await startServer({ dataDir: noKeyTarget });
    try {
      const admin3 = srv3.client();
      ok(await admin3.post('/api/auth/login', { username: 'zhangmin', password: 'admin-pass-123' }));
      const s3 = ok(await admin3.get('/api/admin/settings')).settings;
      assert.equal(s3.webhook.secretConfigured, true);
      assert.equal(srv3.app.core.secretBox.decrypt(srv3.app.core.settings.getWebhook().secretEnc), 'whs-backup-secret');
      const item3 = ok(await admin3.get(`/api/items/${itemId}`));
      assert.equal(item3.item.status, 'done');
      const ev3 = item3.submissions[0].evidence.find((e: any) => e.kind === 'file');
      const evDl3 = await admin3.get(`/api/evidence/${ev3.id}/download`);
      assert.equal(evDl3.status, 200);
      assert.equal(evDl3.buffer.toString('utf8'), evidenceText);
    } finally {
      await srv3.close();
    }
  } finally {
    await fx.server.close();
    for (const dir of cleanup) removeDir(dir);
  }
});
