import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Db } from '../server/src/db/database.ts';
import { SCHEMA_VERSION } from '../server/src/db/schema.ts';
import { bootstrap, createMeeting, expectStatus, ok, removeDir, toneWav, uploadAudio } from './helpers.ts';

test('转写片段文字可编辑校对，保留首次识别原文，下游引用使用新文字', async () => {
  const dataDir = path.join(os.tmpdir(), `perfi-seg-edit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const fx = await bootstrap({ dataDir });
  try {
    const lilei = fx.members['李雷'];
    assert.ok(lilei);
    const m = await createMeeting(fx.admin, { title: '转写文字校对测试', participantIds: [lilei.id] });
    const mat = await uploadAudio(fx.admin, m.id, '校对样本.wav', toneWav(440, 3000));
    const orig1 = '要形成读半识相，尽快推进。';
    const orig2 = '好的，我来负责落实。';
    fx.server.app.core.materials.replaceSegments(mat.id, [
      { startMs: 0, endMs: 2000, speakerKey: 'S1', text: orig1 },
      { startMs: 2100, endMs: 4000, speakerKey: 'S2', text: orig2 },
    ]);

    const d0 = ok(await fx.admin.get(`/api/meetings/${m.id}`));
    const segs0 = d0.segments.filter((s: any) => s.materialId === mat.id);
    assert.equal(segs0.length, 2);
    const seg1 = segs0.find((s: any) => s.text === orig1);
    assert.ok(seg1);
    assert.equal(seg1.textEdited, false);
    assert.equal(seg1.originalText, null);
    assert.equal(seg1.editable, true);

    // 参会人视角不可编辑，也不能调用编辑接口
    const dl = ok(await lilei.client.get(`/api/meetings/${m.id}`));
    const dlSeg = dl.segments.find((s: any) => s.id === seg1.id);
    assert.equal(dlSeg.text, orig1);
    assert.equal(dlSeg.editable, false);
    expectStatus(await lilei.client.post(`/api/segments/${seg1.id}/text`, { text: '擅自修改' }), 403);

    // 非法输入校验
    expectStatus(await fx.admin.post(`/api/segments/${seg1.id}/text`, { text: '   ' }), 400);
    expectStatus(await fx.admin.post(`/api/segments/${seg1.id}/text`, { text: 123 }), 400);
    expectStatus(await fx.admin.post(`/api/segments/${seg1.id}/text`, { text: '字'.repeat(10001) }), 400);
    expectStatus(await fx.admin.post('/api/segments/seg_not_exists/text', { text: '测试' }), 404);

    // 第一次编辑：保留首次识别原文
    const edited1 = ok(await fx.admin.post(`/api/segments/${seg1.id}/text`, { text: '  要形成督办事项，尽快推进。\r\n' }));
    assert.equal(edited1.segment.text, '要形成督办事项，尽快推进。');
    assert.equal(edited1.segment.textEdited, true);
    assert.equal(edited1.segment.originalText, orig1);

    // 再次编辑：原文始终保留第一次 ASR 文本
    const edited2 = ok(await fx.admin.post(`/api/segments/${seg1.id}/text`, { text: '要形成督办事项，本周五前完成推进。' }));
    assert.equal(edited2.segment.originalText, orig1);
    assert.equal(edited2.segment.textEdited, true);

    // 修改后的文字可用于候选引用匹配，旧错字不再匹配到新文本
    const candOk = ok(await fx.admin.post(`/api/meetings/${m.id}/candidates`, {
      title: '推进督办事项',
      requirement: '本周五前完成督办事项推进',
      sourceQuotes: [{ quote: '督办事项', segmentId: seg1.id }],
    }));
    assert.equal(candOk.candidate.sourceQuotes.length, 1);
    assert.equal(candOk.candidate.sourceQuotes[0].segmentId, seg1.id);

    const candOld = ok(await fx.admin.post(`/api/meetings/${m.id}/candidates`, {
      title: '引用旧错字验证',
      requirement: '验证旧错字不再匹配',
      sourceQuotes: [{ quote: '读半识相', segmentId: seg1.id }],
    }));
    assert.equal(candOld.candidate.sourceQuotes.length, 0);

    // 改回首次识别原文后清除“已校对”状态
    const reverted = ok(await fx.admin.post(`/api/segments/${seg1.id}/text`, { text: orig1 }));
    assert.equal(reverted.segment.text, orig1);
    assert.equal(reverted.segment.textEdited, false);
    assert.equal(reverted.segment.originalText, null);

    // 再次编辑后拆分：两段文字拼接正确，且不会把整段原文错误挂到半段上
    ok(await fx.admin.post(`/api/segments/${seg1.id}/text`, { text: orig1 }));
    const split = ok(await fx.admin.post(`/api/segments/${seg1.id}/split`, { ratio: 0.5, textOffset: 6 }));
    assert.equal(split.original.text + split.created.text, orig1);
    assert.equal(split.original.textEdited, false);
    assert.equal(split.created.textEdited, false);
    assert.equal(split.original.originalText, null);

    // 旧版 schema_version=1 数据库缺少 original_text 列时可无损迁移
    const dbPath = fx.server.app.core.db.path;
    await fx.server.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec('ALTER TABLE transcript_segments DROP COLUMN original_text');
    raw.prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run();
    raw.close();

    const migrated = new Db(dbPath);
    const cols = migrated.raw.prepare('PRAGMA table_info(transcript_segments)').all() as { name: string }[];
    assert.ok(cols.some((c) => c.name === 'original_text'), '迁移后应存在 original_text 列');
    assert.equal(migrated.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")?.value, String(SCHEMA_VERSION));
    assert.ok(migrated.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meeting_minutes'"), '迁移后应存在 meeting_minutes 表');
    const preserved = migrated.get<{ text: string }>('SELECT text FROM transcript_segments WHERE id = ?', seg1.id);
    assert.ok(preserved);
    migrated.close();
  } finally {
    await fx.server.close();
    removeDir(dataDir);
  }
});
