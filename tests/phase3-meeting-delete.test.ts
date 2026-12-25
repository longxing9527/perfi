import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootstrap, createMeeting, expectStatus, ok, removeDir, toneWav, uploadAudio } from './helpers.ts';

test('删除会议：权限控制、已发布事项保护、运行中任务保护及级联数据与文件清理', async () => {
  const dataDir = path.join(os.tmpdir(), `perfi-meeting-del-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const fx = await bootstrap({ dataDir });
  try {
    const lilei = fx.members['李雷'];
    const core = fx.server.app.core;

    // 两个会议：mKeep 保留，mDel 待删除
    const mKeep = await createMeeting(fx.admin, { title: '保留会议', participantIds: [lilei.id] });
    const mDel = await createMeeting(fx.admin, { title: '待删除会议', participantIds: [lilei.id] });
    const matDel = await uploadAudio(fx.admin, mDel.id, '待删录音.wav', toneWav(440, 2000));
    core.materials.replaceSegments(matDel.id, [{ startMs: 0, endMs: 1500, speakerKey: 'S1', text: '本周要形成督办事项。' }]);
    // 停止上传入队的转写任务干扰，模拟已转写完成状态
    core.db.run("UPDATE materials SET status = 'ready' WHERE id = ?", matDel.id);
    core.db.run("UPDATE background_jobs SET status = 'done' WHERE payload LIKE ?", `%${matDel.id}%`);
    const matKeep = await uploadAudio(fx.admin, mKeep.id, '保留录音.wav', toneWav(550, 2000));
    core.materials.replaceSegments(matKeep.id, [{ startMs: 0, endMs: 1500, speakerKey: 'S1', text: '保留会议的转写内容。' }]);
    core.db.run("UPDATE materials SET status = 'ready' WHERE id = ?", matKeep.id);
    core.db.run("UPDATE background_jobs SET status = 'done' WHERE payload LIKE ?", `%${matKeep.id}%`);

    // mDel 添加草稿候选
    const cand = ok(await fx.admin.post(`/api/meetings/${mDel.id}/candidates`, { title: '草稿事项', requirement: '待核对' })).candidate;
    assert.ok(cand.id);

    // 在保留会议下造一条已发布事项 I0，并在 mDel 中引用 I0、留下反馈
    const now = new Date().toISOString();
    core.db.run(
      `INSERT INTO items(id, title, requirement, owner_id, organizer_id, original_due_date, due_date, status, source_meeting_id, created_at, updated_at)
       VALUES('item_keep_1', '保留督办事项', '要求', ?, ?, '2026-12-30', '2026-12-30', 'in_progress', ?, ?, ?)`,
      fx.adminUser.id,
      fx.adminUser.id,
      mKeep.id,
      now,
      now,
    );
    core.db.run(
      `INSERT INTO meeting_item_refs(id, meeting_id, item_id, added_by, created_at) VALUES('ref_del_1', ?, 'item_keep_1', ?, ?)`,
      mDel.id,
      fx.adminUser.id,
      now,
    );
    core.db.run(
      `INSERT INTO item_feedback(id, item_id, meeting_id, author_id, content, created_at) VALUES('fb_del_1', 'item_keep_1', ?, ?, '保留事项下的进展反馈', ?)`,
      mDel.id,
      lilei.id,
      now,
    );
    // mDel 相关通知与待发邮件、待执行后台任务
    core.db.run(
      "INSERT INTO notifications(id, user_id, type, title, body, meeting_id, created_at) VALUES('ntf_del_1', ?, 'info', '通知', '内容', ?, ?)",
      lilei.id,
      mDel.id,
      now,
    );
    core.db.run(
      `INSERT INTO notification_outbox(id, channel, event_type, meeting_id, recipient_user_id, dedupe_key, payload, status, next_attempt_at, created_at)
       VALUES('outbox_del_1', 'email', 'meeting_test', ?, ?, 'dedupe-del-1', '{}', 'pending', ?, ?)`,
      mDel.id,
      lilei.id,
      now,
      now,
    );
    const job = core.jobs.enqueue('transcribe', { materialId: matDel.id }, { dedupeKey: `test-del-job-${Date.now()}` });

    const storedAbs = core.materials.absPath(matDel.stored_path);
    assert.equal(fs.existsSync(storedAbs), true, '上传文件应已落盘');

    // 1) 非组织者（含参会人）删除返回 403
    expectStatus(await lilei.client.request('DELETE', `/api/meetings/${mDel.id}`), 403);
    // 2) 不存在的会议 404
    expectStatus(await fx.admin.request('DELETE', '/api/meetings/m_not_found'), 404);

    // 3) 转写任务进行中禁止删除（409）
    core.db.run("UPDATE materials SET status = 'processing' WHERE id = ?", matDel.id);
    expectStatus(await fx.admin.request('DELETE', `/api/meetings/${mDel.id}`), 409);
    core.db.run("UPDATE materials SET status = 'ready' WHERE id = ?", matDel.id);

    // 4) 删除 mDel 成功
    const delRes = ok(await fx.admin.request('DELETE', `/api/meetings/${mDel.id}`));
    assert.equal(delRes.ok, true);

    expectStatus(await fx.admin.get(`/api/meetings/${mDel.id}`), 404);
    assert.equal(core.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM transcript_segments WHERE meeting_id = ?', mDel.id)?.c, 0);
    assert.equal(core.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM candidates WHERE meeting_id = ?', mDel.id)?.c, 0);
    assert.equal(core.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM meeting_participants WHERE meeting_id = ?', mDel.id)?.c, 0);
    assert.equal(core.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM meeting_item_refs WHERE meeting_id = ?', mDel.id)?.c, 0, '跨会引用链接应删除');
    assert.equal(core.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM notifications WHERE meeting_id = ?', mDel.id)?.c, 0);
    assert.equal(core.db.get<{ status: string }>("SELECT status FROM notification_outbox WHERE id = 'outbox_del_1'")?.status, 'cancelled', '待发邮件应取消');
    assert.equal(core.db.get<{ status: string }>('SELECT status FROM background_jobs WHERE id = ?', job)?.status, 'cancelled', '待发任务应取消');
    assert.equal(fs.existsSync(storedAbs), false, '录音文件应被删除');

    // 其他会议的已发布事项与其收到的反馈仍保留，反馈解除会议关联
    assert.ok(core.db.get("SELECT id FROM items WHERE id = 'item_keep_1'"));
    assert.equal(core.db.get<{ meeting_id: string | null }>("SELECT meeting_id FROM item_feedback WHERE id = 'fb_del_1'")?.meeting_id, null);
    assert.ok(core.db.get('SELECT id FROM transcript_segments WHERE material_id = ?', matKeep.id));
    assert.ok(core.db.get('SELECT id FROM materials WHERE id = ?', matKeep.id));

    // 5) 已有已发布督办事项的会议禁止删除（包括通过候选关联的情况）
    const mPub = await createMeeting(fx.admin, { title: '已发布会议' });
    const cPub = ok(await fx.admin.post(`/api/meetings/${mPub.id}/candidates`, { title: '正式事项', requirement: '执行' })).candidate;
    core.db.run(
      `INSERT INTO items(id, title, requirement, owner_id, organizer_id, original_due_date, due_date, status, source_meeting_id, source_candidate_id, created_at, updated_at)
       VALUES('item_pub_1', '正式事项', '执行', ?, ?, '2026-12-30', '2026-12-30', 'in_progress', ?, ?, ?, ?)`,
      fx.adminUser.id,
      fx.adminUser.id,
      mPub.id,
      cPub.id,
      now,
      now,
    );
    expectStatus(await fx.admin.request('DELETE', `/api/meetings/${mPub.id}`), 409);
    assert.ok(core.db.get('SELECT id FROM meetings WHERE id = ?', mPub.id));
    assert.ok(core.db.get("SELECT id FROM items WHERE id = 'item_pub_1'"));

    // 审计日志记录了删除行为
    assert.ok(core.db.get("SELECT id FROM audit_log WHERE action = 'meeting.delete' AND target_id = ?", mDel.id));
  } finally {
    await fx.server.close();
    removeDir(dataDir);
  }
});
