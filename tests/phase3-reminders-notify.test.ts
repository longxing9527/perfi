import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bootstrap,
  createMeeting,
  expectStatus,
  ok,
  removeDir,
  startWebhookReceiver,
  submitEvidence,
  verifyWebhookSignature,
} from './helpers.ts';
import type { Fixture } from './helpers.ts';

function parsePayload(row: any): any {
  try {
    return JSON.parse(row.payload);
  } catch {
    return null;
  }
}

function reminderRows(fx: Fixture, itemId: string): any[] {
  return fx.server.app.core.db.all<any>(
    "SELECT * FROM notification_outbox WHERE item_id = ? AND event_type LIKE 'reminder_%' ORDER BY rowid ASC",
    itemId,
  );
}

function outboxRow(fx: Fixture, id: string): any {
  return fx.server.app.core.db.get<any>('SELECT * FROM notification_outbox WHERE id = ?', id);
}

async function createItem(
  fx: Fixture,
  meetingId: string,
  input: { title: string; ownerId: string; dueDate: string; criteria?: string[] },
): Promise<string> {
  const cand = ok(await fx.admin.post(`/api/meetings/${meetingId}/candidates`, {
    title: input.title,
    requirement: `要求：${input.title}`,
    ownerUserId: input.ownerId,
    dueDate: input.dueDate,
    acceptanceCriteria: input.criteria ?? ['提交报价单'],
    publicSummary: `【公开】${input.title}`,
  })).candidate;
  return ok(await fx.admin.post(`/api/candidates/${cand.id}/publish`, {})).itemId;
}

function enqueueManualReminder(fx: Fixture, itemId: string, recipientId: string, channel: 'email' | 'webhook'): string {
  fx.server.app.core.notifications.enqueue({
    eventType: 'reminder_due_today',
    itemId,
    recipientUserId: recipientId,
    recipientRole: 'owner',
    version: 'manual-pending',
    title: '待发送提醒',
    body: '待发送提醒',
    link: `/items/${itemId}`,
    channels: [channel],
  });
  const row = fx.server.app.core.db.get<{ id: string }>(
    "SELECT id FROM notification_outbox WHERE item_id = ? AND status = 'pending' ORDER BY rowid DESC LIMIT 1",
    itemId,
  );
  assert.ok(row);
  return row!.id;
}

test('阶段3：提醒到期前/当天/逾期/周期/升级、休眠补发、待验收暂停、办结停止、改派停发、延期仅批准后改期', async () => {
  const fx = await bootstrap({ users: [{ username: 'lilei', displayName: '李雷' }, { username: 'hanmeimei', displayName: '韩梅梅' }] });
  try {
    const lilei = fx.members['李雷'];
    const han = fx.members['韩梅梅'];
    const meeting = await createMeeting(fx.admin, {
      title: '提醒调度测试会议',
      participantIds: [lilei.id, han.id],
    });
    ok(await fx.admin.put('/api/admin/settings/reminders', {
      publishNotifyOwner: true,
      dueBeforeDays: 1,
      dueToday: true,
      overdueAsk: { enabled: true, afterDays: 1, repeatEveryDays: 2, target: 'owner' },
      overdueEscalate: { enabled: true, afterDays: 3, repeatEveryDays: 0, target: 'organizer' },
      helpNotifyOrganizer: true,
    }));
    const tick = async (dateStr: string) => {
      const r = await fx.server.app.core.reminders.tick(new Date(`${dateStr}T02:00:00.000Z`));
      await fx.server.app.core.notifications.dispatchPending();
      return r;
    };

    // ---- 主事项：到期前 1 天、当天、逾期 1 天、周期重复、逾期 3 天升级 ----
    const itemMain = await createItem(fx, meeting.id, { title: '主提醒事项', ownerId: lilei.id, dueDate: '2026-03-12' });
    await tick('2026-03-10');
    assert.equal(reminderRows(fx, itemMain).length, 0, '距离截止 2 天且提前提醒为 1 天时不应提醒');

    await tick('2026-03-11');
    let rows = reminderRows(fx, itemMain);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].event_type, 'reminder_due_before');
    assert.equal(rows[0].recipient_user_id, lilei.id);
    assert.equal(rows[0].status, 'sent');
    let p = parsePayload(rows[0]);
    assert.match(p.title, /还有 1 天截止|将于 2026-03-12 截止/);
    assert.match(p.body, /还有 1 天截止/);
    assert.equal(p.body.includes('已超过截止日期'), false, '到期前提醒不得写成逾期文案');
    // 同日重复 tick 不重复派发
    await tick('2026-03-11');
    assert.equal(reminderRows(fx, itemMain).length, 1);

    await tick('2026-03-12');
    rows = reminderRows(fx, itemMain);
    const today = rows.filter((r) => r.event_type === 'reminder_due_today');
    assert.equal(today.length, 1);
    assert.equal(today[0].recipient_user_id, lilei.id);
    assert.match(parsePayload(today[0]).title, /今天截止/);
    await tick('2026-03-12');
    assert.equal(reminderRows(fx, itemMain).filter((r) => r.event_type === 'reminder_due_today').length, 1);

    await tick('2026-03-13');
    rows = reminderRows(fx, itemMain);
    let asks = rows.filter((r) => r.event_type === 'reminder_overdue_ask');
    assert.equal(asks.length, 1, '逾期 1 天首次催办');
    assert.equal(asks[0].recipient_user_id, lilei.id);
    assert.match(parsePayload(asks[0]).body, /已超过截止日期 2026-03-12 1 天/);
    assert.equal(rows.filter((r) => r.event_type === 'reminder_overdue_escalate').length, 0, '逾期 1 天尚未升级');

    await tick('2026-03-14');
    assert.equal(reminderRows(fx, itemMain).filter((r) => r.event_type === 'reminder_overdue_ask').length, 1, '周期未到不重复催办');

    await tick('2026-03-15');
    rows = reminderRows(fx, itemMain);
    asks = rows.filter((r) => r.event_type === 'reminder_overdue_ask');
    assert.equal(asks.length, 2, '逾期 3 天按每 2 天周期应产生第二条催办');
    const escalate = rows.filter((r) => r.event_type === 'reminder_overdue_escalate');
    assert.equal(escalate.length, 1, '逾期 3 天通知组织者升级');
    assert.equal(escalate[0].recipient_user_id, fx.adminUser.id);
    assert.match(parsePayload(escalate[0]).body, /李雷.*主提醒事项.*3 天/);
    // 去重键不同、事件编号不同
    const ids = new Set(rows.map((r) => r.id));
    assert.equal(ids.size, rows.length);
    // 站内通知确实可见
    const lileiNotifs = ok(await lilei.client.get('/api/notifications')).notifications;
    assert.ok(lileiNotifs.some((n: any) => n.type === 'reminder_due_before' && n.item_id === itemMain));
    const adminNotifs = ok(await fx.admin.get('/api/notifications')).notifications;
    assert.ok(adminNotifs.some((n: any) => n.type === 'reminder_overdue_escalate' && n.item_id === itemMain));

    // ---- 休眠恢复补发：停机期间错过到期前/当天，恢复后只对当前有效状态补发 ----
    const itemSleep = await createItem(fx, meeting.id, { title: '休眠补发事项', ownerId: lilei.id, dueDate: '2026-03-12' });
    await tick('2026-03-16'); // 直接跳到逾期 4 天
    const sleepRows = reminderRows(fx, itemSleep);
    assert.equal(sleepRows.filter((r) => r.event_type === 'reminder_due_before').length, 0, '过期后不补发过时的到期前提醒');
    assert.equal(sleepRows.filter((r) => r.event_type === 'reminder_due_today').length, 0, '不补发过时的当天提醒');
    const sleepAsk = sleepRows.filter((r) => r.event_type === 'reminder_overdue_ask');
    assert.equal(sleepAsk.length, 1, '按当前逾期周期补发一条最新催办');
    assert.match(parsePayload(sleepAsk[0]).body, /4 天/);
    assert.equal(sleepRows.filter((r) => r.event_type === 'reminder_overdue_escalate').length, 1);

    // ---- 待验收暂停：待验收期间不催办，提交时取消未发送的提醒 ----
    const itemPending = await createItem(fx, meeting.id, { title: '待验收暂停事项', ownerId: lilei.id, dueDate: '2026-03-12' });
    const pendingReminderId = enqueueManualReminder(fx, itemPending, lilei.id, 'email');
    await submitEvidence(lilei.client, itemPending, '已提交报价单。');
    await fx.server.app.core.notifications.dispatchPending();
    const pendingRow = outboxRow(fx, pendingReminderId);
    assert.equal(pendingRow.status, 'cancelled', '提交验收后应取消尚未发送的催办');
    assert.match(String(pendingRow.last_error), /暂停|停止催办|状态已变化/);
    // 不运行验收队列，保持 pending_acceptance
    await tick('2026-03-17');
    assert.equal(reminderRows(fx, itemPending).filter((r) => r.event_type !== 'reminder_due_today').length, 0, '待验收状态不产生新催办');

    // ---- 办结停止 ----
    const itemDone = await createItem(fx, meeting.id, { title: '办结停止事项', ownerId: lilei.id, dueDate: '2026-03-12' });
    await submitEvidence(lilei.client, itemDone, '已提交报价单。');
    await fx.server.drain();
    const doneDetail = ok(await fx.admin.get(`/api/items/${itemDone}`));
    assert.equal(doneDetail.item.status, 'done');
    await tick('2026-03-18');
    assert.equal(reminderRows(fx, itemDone).length, 0, '已办结事项不再催办');

    // ---- 改派：取消原负责人未发送提醒，后续提醒发给新负责人 ----
    const itemReassign = await createItem(fx, meeting.id, { title: '改派事项', ownerId: lilei.id, dueDate: '2026-03-12' });
    await tick('2026-03-12');
    const oldEmailReminderId = enqueueManualReminder(fx, itemReassign, lilei.id, 'email');
    const reassign = ok(await fx.admin.post(`/api/items/${itemReassign}/reassign`, { newOwnerId: han.id, reason: '工作调整' }));
    assert.equal(reassign.ok, true);
    const cancelledOld = outboxRow(fx, oldEmailReminderId);
    assert.equal(cancelledOld.status, 'cancelled');
    assert.match(String(cancelledOld.last_error), /负责人已变更|取消/);
    await fx.server.app.core.notifications.dispatchPending();
    const oldRows = reminderRows(fx, itemReassign).filter((r) => r.recipient_user_id === lilei.id);
    assert.equal(oldRows.every((r) => r.status !== 'pending'), true, '改派后原负责人的提醒不得再发送');
    await tick('2026-03-13');
    const newAsk = reminderRows(fx, itemReassign).filter((r) => r.event_type === 'reminder_overdue_ask');
    assert.equal(newAsk.length, 1);
    assert.equal(newAsk[0].recipient_user_id, han.id, '逾期催办应发给新负责人');
    const adminReassignNotifs = ok(await han.client.get('/api/notifications')).notifications;
    assert.ok(adminReassignNotifs.some((n: any) => n.type === 'reassigned' && n.item_id === itemReassign));

    // ---- 延期：仅批准后改期，保留原期限；旧日期未发提醒取消 ----
    const itemExt = await createItem(fx, meeting.id, { title: '延期事项', ownerId: lilei.id, dueDate: '2026-03-12' });
    await tick('2026-03-12');
    const extReminderId = enqueueManualReminder(fx, itemExt, lilei.id, 'webhook');
    const extReq = ok(await lilei.client.post(`/api/items/${itemExt}/extensions`, { newDueDate: '2026-03-20', reason: '供应商延期交货' }));
    assert.equal(extReq.status, 'pending');
    let extDetail = ok(await fx.admin.get(`/api/items/${itemExt}`));
    assert.equal(extDetail.item.dueDate, '2026-03-12', '未批准前截止日期不变');
    assert.equal(extDetail.item.originalDueDate, '2026-03-12');
    assert.equal(extDetail.extensionRequests[0].status, 'pending');
    // 非组织者不能审批
    expectStatus(await han.client.post(`/api/extensions/${extReq.id}/decide`, { approve: true }), 403);
    const extApprove = ok(await fx.admin.post(`/api/extensions/${extReq.id}/decide`, { approve: true, note: '同意延期' }));
    assert.equal(extApprove.status, 'approved');
    extDetail = ok(await fx.admin.get(`/api/items/${itemExt}`));
    assert.equal(extDetail.item.dueDate, '2026-03-20');
    assert.equal(extDetail.item.originalDueDate, '2026-03-12', '批准后保留原期限');
    assert.equal(extDetail.extensionRequests[0].status, 'approved');
    assert.equal(extDetail.extensionRequests[0].decisionNote, '同意延期');
    assert.equal(outboxRow(fx, extReminderId).status, 'cancelled', '批准延期后旧日期的未发提醒应取消');
    await fx.server.app.core.notifications.dispatchPending();
    const rowsBefore = reminderRows(fx, itemExt).length;
    await tick('2026-03-14');
    assert.equal(reminderRows(fx, itemExt).length, rowsBefore, '改期后不再按旧日期逾期催办');
    await tick('2026-03-19');
    const extBefore = reminderRows(fx, itemExt).filter((r) => r.event_type === 'reminder_due_before');
    assert.equal(extBefore.length, 1);
    assert.match(parsePayload(extBefore[0]).title, /2026-03-20/);
    await tick('2026-03-20');
    const extTodayNew = reminderRows(fx, itemExt).filter(
      (r) => r.event_type === 'reminder_due_today' && parsePayload(r).body.includes('2026-03-20'),
    );
    assert.equal(extTodayNew.length, 1, '改期后的当天提醒按新日期生成一次');
    assert.match(parsePayload(extTodayNew[0]).title, /今天截止/);
    const lileiExtNotifs = ok(await lilei.client.get('/api/notifications')).notifications;
    assert.ok(lileiExtNotifs.some((n: any) => n.type === 'extension_result' && n.item_id === itemExt));

    // 延期驳回：截止日期保持不变
    const itemReject = await createItem(fx, meeting.id, { title: '驳延期事项', ownerId: lilei.id, dueDate: '2026-03-25' });
    const rejReq = ok(await lilei.client.post(`/api/items/${itemReject}/extensions`, { newDueDate: '2026-03-30', reason: '希望宽限' }));
    const rej = ok(await fx.admin.post(`/api/extensions/${rejReq.id}/decide`, { approve: false, note: '理由不足' }));
    assert.equal(rej.status, 'rejected');
    const rejDetail = ok(await fx.admin.get(`/api/items/${itemReject}`));
    assert.equal(rejDetail.item.dueDate, '2026-03-25');
    assert.equal(rejDetail.item.originalDueDate, '2026-03-25');
    assert.equal(rejDetail.extensionRequests[0].status, 'rejected');
    assert.ok(ok(await lilei.client.get('/api/notifications')).notifications.some((n: any) => n.type === 'extension_result' && n.item_id === itemReject && String(n.title).includes('未通过')));
  } finally {
    await fx.server.close();
    removeDir(fx.dataDir);
  }
});

test('阶段3：Webhook 签名与事件编号、去重、失败重试与保留、重试接口、公开范围载荷、邮件失败保留', async () => {
  const receiver = await startWebhookReceiver(200);
  const fx = await bootstrap({ users: [{ username: 'lilei', displayName: '李雷' }, { username: 'hanmeimei', displayName: '韩梅梅' }] });
  try {
    const lilei = fx.members['李雷'];
    const han = fx.members['韩梅梅'];
    const meeting = await createMeeting(fx.admin, {
      title: '通知渠道测试会议',
      participantIds: [lilei.id, han.id],
    });
    ok(await fx.admin.put('/api/admin/settings/webhook', {
      enabled: true,
      url: receiver.url,
      secret: 'whs-secret',
      timeoutMs: 2000,
    }));
    const settings = ok(await fx.admin.get('/api/admin/settings')).settings;
    assert.equal(settings.webhook.enabled, true);
    assert.equal(settings.webhook.secretConfigured, true);
    assert.equal(JSON.stringify(settings).includes('whs-secret'), false, '接口不得回显 Webhook 密钥');
    const rawRow = fx.server.app.core.db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'webhook'");
    assert.equal(String(rawRow?.value).includes('whs-secret'), false, '数据库不得保存明文密钥');

    // 测试 Webhook 连接（perfi.test 事件，带签名）
    const testRes = ok(await fx.admin.post('/api/admin/settings/test', { target: 'webhook' }));
    assert.equal(testRes.ok, true);
    assert.equal(receiver.events.length, 1);
    const testEv = receiver.events[0];
    assert.equal(testEv.json.event, 'perfi.test');
    assert.equal(testEv.headers['x-perfi-event'], 'perfi.test');
    assert.equal(testEv.headers['x-perfi-event-id'], testEv.json.eventId);
    assert.equal(verifyWebhookSignature('whs-secret', testEv.raw, testEv.headers['x-perfi-signature']), true);
    receiver.events.length = 0;

    // ---- 发布事件：完整事件编号、签名、负责人可见载荷；重复发布不重复派发 ----
    const cand = ok(await fx.admin.post(`/api/meetings/${meeting.id}/candidates`, {
      title: '发布通知事项',
      requirement: '要求：需要提交报价单',
      ownerUserId: lilei.id,
      dueDate: '2026-03-12',
      acceptanceCriteria: ['提交报价单'],
      publicSummary: '【公开】发布通知事项',
    })).candidate;
    const itemPublished = ok(await fx.admin.post(`/api/candidates/${cand.id}/publish`, {})).itemId;
    await fx.server.app.core.notifications.dispatchPending();
    const pubEvents = receiver.events.filter((ev) => ev.json?.event === 'published' && ev.json?.item?.id === itemPublished);
    assert.equal(pubEvents.length, 1);
    const pubEv = pubEvents[0];
    assert.equal(pubEv.headers['x-perfi-event'], 'published');
    assert.equal(pubEv.headers['x-perfi-event-id'], pubEv.json.eventId);
    assert.equal(verifyWebhookSignature('whs-secret', pubEv.raw, pubEv.headers['x-perfi-signature']), true);
    assert.equal(pubEv.headers['user-agent'], 'Perfi-Webhook/0.1');
    const outboxPublished = fx.server.app.core.db.get<any>("SELECT * FROM notification_outbox WHERE event_type = 'published' AND channel = 'webhook' AND item_id = ?", itemPublished);
    assert.equal(pubEv.json.eventId, outboxPublished.id, '事件编号与发送记录一致');
    assert.equal(pubEv.json.recipient.id, lilei.id);
    assert.equal(pubEv.json.link, `/items/${itemPublished}`);
    assert.equal(pubEv.json.item.requirement, '要求：需要提交报价单', '负责人应收到完整事项字段');
    assert.equal(pubEv.json.item.dueDate, '2026-03-12');
    assert.deepEqual(pubEv.json.item.acceptanceCriteria, ['提交报价单']);
    assert.ok(pubEv.json.createdAt);

    // 重复发布幂等且不重复发送 Webhook
    const again = ok(await fx.admin.post(`/api/candidates/${cand.id}/publish`, {}));
    assert.equal(again.idempotent, true);
    await fx.server.app.core.notifications.dispatchPending();
    assert.equal(receiver.events.filter((ev) => ev.json?.event === 'published' && ev.json?.item?.id === itemPublished).length, 1);

    // ---- 失败重试：前两次 500/503，第三次成功，事件编号保持不变 ----
    const itemRetry = await createItem(fx, meeting.id, { title: '重试提醒事项', ownerId: lilei.id, dueDate: '2026-03-12' });
    // 上面的 createItem 发布也会产生事件，先清空接收记录便于断言
    await fx.server.app.core.notifications.dispatchPending();
    receiver.events.length = 0;
    const retryAttempts = new Map<string, number>();
    receiver.setResponder((ev) => {
      if (ev.json?.item?.id !== itemRetry) return 200;
      const n = (retryAttempts.get(itemRetry) ?? 0) + 1;
      retryAttempts.set(itemRetry, n);
      if (n === 1) return 500;
      if (n === 2) return 503;
      return 200;
    });
    await fx.server.app.core.reminders.tick(new Date('2026-03-11T02:00:00.000Z'));
    let retryRow = reminderRows(fx, itemRetry).find((r) => r.channel === 'webhook' && r.event_type === 'reminder_due_before')!;
    assert.ok(retryRow);
    assert.equal(retryRow.status, 'pending');
    assert.equal(retryRow.attempts, 1);
    assert.match(String(retryRow.last_error), /500/);
    await fx.server.app.core.notifications.dispatchPending();
    retryRow = outboxRow(fx, retryRow.id);
    assert.equal(retryRow.status, 'pending');
    assert.equal(retryRow.attempts, 2);
    assert.match(String(retryRow.last_error), /503/);
    await fx.server.app.core.notifications.dispatchPending();
    retryRow = outboxRow(fx, retryRow.id);
    assert.equal(retryRow.status, 'sent');
    assert.equal(retryRow.attempts, 3);
    assert.equal(retryRow.last_error, null);
    assert.ok(retryRow.sent_at);
    const retryEvents = receiver.events.filter((ev) => ev.json?.eventId === retryRow.id);
    assert.equal(retryEvents.length, 3, '三次尝试使用同一事件编号');
    assert.equal(retryEvents.every((ev) => ev.headers['x-perfi-event-id'] === retryRow.id), true);
    assert.equal(verifyWebhookSignature('whs-secret', retryEvents[0].raw, retryEvents[0].headers['x-perfi-signature']), true);

    // ---- 失败保留：重试耗尽进入 failed，可在后台查看并手动重试成功 ----
    const itemFail = await createItem(fx, meeting.id, { title: '失败保留事项', ownerId: lilei.id, dueDate: '2026-03-12' });
    await fx.server.app.core.notifications.dispatchPending();
    receiver.events.length = 0;
    receiver.setResponder(() => 500);
    await fx.server.app.core.reminders.tick(new Date('2026-03-12T02:00:00.000Z'));
    // 找到 itemFail 的当天提醒 Webhook 记录
    let failRow = reminderRows(fx, itemFail).find((r) => r.channel === 'webhook' && r.event_type === 'reminder_due_today')!;
    assert.ok(failRow);
    assert.equal(failRow.status, 'pending');
    assert.equal(failRow.attempts, 1);
    await fx.server.app.core.notifications.dispatchPending();
    await fx.server.app.core.notifications.dispatchPending();
    failRow = outboxRow(fx, failRow.id);
    assert.equal(failRow.status, 'failed', '三次失败后保留失败状态');
    assert.equal(failRow.attempts, 3);
    assert.match(String(failRow.last_error), /Webhook 响应 500/);
    const failedList = ok(await fx.admin.get('/api/admin/outbox?status=failed')).outbox;
    const listed = failedList.find((r: any) => r.id === failRow.id);
    assert.ok(listed);
    assert.equal(listed.channel, 'webhook');
    assert.equal(listed.eventType, 'reminder_due_today');
    assert.equal(listed.status, 'failed');
    assert.equal(listed.attempts, 3);
    assert.ok(String(listed.lastError).includes('500'));
    // 手动重试：恢复接收端后成功发送，同一事件编号
    receiver.setResponder(() => 200);
    receiver.events.length = 0;
    expectStatus(await fx.admin.post(`/api/admin/outbox/${failRow.id}/retry`, {}), 200);
    for (let i = 0; i < 4; i++) {
      await fx.server.app.core.notifications.dispatchPending();
      if (outboxRow(fx, failRow.id).status !== 'pending') break;
    }
    const retriedRow = outboxRow(fx, failRow.id);
    assert.equal(retriedRow.status, 'sent');
    assert.equal(retriedRow.last_error, null);
    assert.ok(receiver.events.some((ev) => ev.json?.eventId === failRow.id && ev.headers['x-perfi-event'] === 'reminder_due_today'));

    // ---- 公开范围载荷：非负责人/组织者/复核人只收到公开摘要字段 ----
    receiver.setResponder(() => 200);
    receiver.events.length = 0;
    const fb = ok(await han.client.post(`/api/items/${itemRetry}/feedback`, {
      content: '请更新公开进展',
      suggestedSummary: '公开进展：报价单已完成一半',
    }));
    assert.equal(fb.status, 'pending');
    // 反馈审核前不对外发送反馈内容通知
    await fx.server.app.core.notifications.dispatchPending();
    assert.equal(receiver.events.filter((ev) => ev.json?.event === 'feedback_pending' && ev.json?.recipient?.id === han.id).length, 0);
    ok(await fx.admin.post(`/api/feedback/${fb.id}/review`, { decision: 'approve', summary: '公开摘要：报价单已完成一半' }));
    await fx.server.app.core.notifications.dispatchPending();
    const fbEvent = receiver.events.find((ev) => ev.json?.event === 'feedback_approved' && ev.json?.item?.id === itemRetry && ev.json?.recipient?.id === han.id);
    assert.ok(fbEvent, '反馈被采纳后应通知反馈人');
    assert.equal(fbEvent!.headers['x-perfi-event'], 'feedback_approved');
    assert.equal(verifyWebhookSignature('whs-secret', fbEvent!.raw, fbEvent!.headers['x-perfi-signature']), true);
    const publicPayload = fbEvent!.json.item;
    assert.deepEqual(Object.keys(publicPayload).sort(), ['id', 'progressConfirmedAt', 'publicSummary', 'status', 'title'].sort());
    assert.equal(publicPayload.publicSummary, '公开摘要：报价单已完成一半');
    assert.equal(publicPayload.requirement, undefined);
    assert.equal(publicPayload.dueDate, undefined);
    assert.equal(publicPayload.acceptanceCriteria, undefined);
    assert.equal(publicPayload.originExcerpt, undefined);
    // 站内通知仅本人可见
    const hanNotifs = ok(await han.client.get('/api/notifications')).notifications;
    const lileiNotifs = ok(await lilei.client.get('/api/notifications')).notifications;
    assert.ok(hanNotifs.some((n: any) => n.type === 'feedback_approved' && n.item_id === itemRetry));
    assert.equal(lileiNotifs.some((n: any) => n.type === 'feedback_approved'), false);

    // ---- 邮件渠道：失败保留可查看；连接测试失败不崩溃 ----
    ok(await fx.admin.put('/api/admin/settings/email', {
      enabled: true,
      host: '127.0.0.1',
      port: 1,
      secure: false,
      username: '',
      password: '',
      from: 'perfi@example.com',
      timeoutMs: 1000,
    }));
    const testEmail = ok(await fx.admin.post('/api/admin/settings/test', {
      target: 'email',
      override: { host: '127.0.0.1', port: 1, timeoutMs: 1000, from: 'perfi@example.com' },
    }));
    assert.equal(testEmail.ok, false);
    assert.match(testEmail.message, /SMTP 连接失败/);
    const itemEmail = await createItem(fx, meeting.id, { title: '邮件失败事项', ownerId: lilei.id, dueDate: '2026-03-30' });
    for (let i = 0; i < 6; i++) {
      await fx.server.app.core.notifications.dispatchPending();
      const row = fx.server.app.core.db.get<any>(
        "SELECT * FROM notification_outbox WHERE item_id = ? AND channel = 'email' AND event_type = 'published'",
        itemEmail,
      );
      if (row && row.status === 'failed') break;
    }
    const emailRow = fx.server.app.core.db.get<any>(
      "SELECT * FROM notification_outbox WHERE item_id = ? AND channel = 'email' AND event_type = 'published'",
      itemEmail,
    );
    assert.ok(emailRow);
    assert.equal(emailRow.status, 'failed');
    assert.equal(emailRow.attempts, 3);
    assert.ok(String(emailRow.last_error).length > 0);
    const failedEmail = ok(await fx.admin.get('/api/admin/outbox?status=failed')).outbox.find((r: any) => r.id === emailRow.id);
    assert.ok(failedEmail);
    assert.equal(failedEmail.channel, 'email');
    assert.equal(failedEmail.recipient, '李雷');
    // 负责人站内通知仍成功
    assert.ok(ok(await lilei.client.get('/api/notifications')).notifications.some((n: any) => n.item_id === itemEmail && n.type === 'published'));
  } finally {
    await receiver.close();
    await fx.server.close();
    removeDir(fx.dataDir);
  }
});
