import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bootstrap,
  createMeeting,
  expectStatus,
  ok,
  removeDir,
  submitEvidence,
  uploadMinutes,
} from './helpers.ts';

const MINUTES = [
  '请张敏负责整理报价单，2026-03-14前提交，验收标准：提交报价单；报价单金额与合同一致。',
  '请李雷负责联系供应商，2026-03-13前完成，验收标准：提供供应商确认函。',
  '请韩梅梅负责准备展会物料，2026-03-15前完成，验收标准：提交物料清单。',
  '请李雷负责更新项目计划，2026-03-14前提交，验收标准：提交新版项目计划。',
  '需要尽快整理客户反馈并输出汇总表，2026-03-16前完成，验收标准：提交客户反馈汇总表。',
  '暂不安排团建活动。',
].join('\n');

test('初始化、登录与基础权限', async () => {
  const fx = await bootstrap();
  try {
    const status = ok(await fx.admin.get('/api/setup/status'));
    assert.equal(status.initialized, true);
    assert.equal(status.orgName, '星海科技');

    const anon = fx.server.client();
    expectStatus(await anon.post('/api/setup', { username: 'other', password: 'password-123' }), 409);
    expectStatus(await anon.post('/api/auth/login', { username: 'zhangmin', password: 'wrong-password' }), 401);
    expectStatus(await anon.get('/api/me'), 401);

    // 非管理员不能访问管理接口
    const lilei = fx.members['李雷'];
    expectStatus(await lilei.client.post('/api/admin/users', { username: 'x1', password: 'password-123', displayName: 'X' }), 403);
    expectStatus(await lilei.client.get('/api/admin/settings'), 403);

    // 退出登录后会话失效
    ok(await lilei.client.post('/api/auth/logout', {}));
    expectStatus(await lilei.client.get('/api/me'), 401);
  } finally {
    await fx.server.close();
    removeDir(fx.dataDir);
  }
});

test('阶段1：五条决议四可发布一缺负责人留草稿、发布幂等且不重复派发', async () => {
  const fx = await bootstrap();
  try {
    const lilei = fx.members['李雷'];
    const han = fx.members['韩梅梅'];
    const meeting = await createMeeting(fx.admin, {
      title: '产品周会（3 月）',
      participantIds: [lilei.id, han.id],
      agendas: [{ title: '报价单与项目计划', content: '确认负责人与截止日期' }],
    });
    const material = await uploadMinutes(fx.admin, meeting.id, '会议纪要.txt', MINUTES);
    assert.equal(material.status, 'ready');
    await fx.server.drain();
    await fx.server.drain();

    const detail = ok(await fx.admin.get(`/api/meetings/${meeting.id}`));
    const drafts = detail.candidates;
    assert.equal(drafts.length, 5, '应提取 5 条候选，且忽略被否定的团建事项');
    const byKeyword = (kw: string) => drafts.find((c: any) => String(c.requirement).includes(kw));
    const cQuote = byKeyword('报价单');
    const cSupplier = byKeyword('供应商');
    const cExpo = byKeyword('展会物料');
    const cPlan = byKeyword('项目计划');
    const cFeedback = byKeyword('客户反馈');
    assert.ok(cQuote && cSupplier && cExpo && cPlan && cFeedback);

    // 字段保留原文出处、相对日期换算与验收标准
    assert.equal(cQuote.ownerName, '张敏');
    assert.equal(cQuote.dueDate, '2026-03-14');
    assert.equal(cQuote.valid, true);
    assert.equal(cQuote.sourceQuotes.length, 1);
    assert.equal(cQuote.fieldSources.title.origin, 'original');
    assert.match(cQuote.sourceQuotes[0].quote, /报价单/);
    assert.deepEqual(cQuote.acceptanceCriteria.length, 2);
    assert.equal(cSupplier.ownerName, '李雷');
    assert.equal(cExpo.ownerName, '韩梅梅');
    assert.equal(cPlan.ownerName, '李雷');

    // 缺负责人：不推断，保留草稿并给出可读错误
    assert.equal(cFeedback.ownerUserId, null);
    assert.equal(cFeedback.valid, false);
    assert.ok(cFeedback.validationErrors.some((e: any) => e.field === 'owner'));
    const pubBad = expectStatus(await fx.admin.post(`/api/candidates/${cFeedback.id}/publish`, {}), 400);
    assert.equal(pubBad.error.code, 'publish_incomplete');
    assert.ok(pubBad.error.details.errors.some((e: any) => e.field === 'owner'));

    // 非组织者不能编辑/发布候选
    expectStatus(await lilei.client.patch(`/api/candidates/${cSupplier.id}`, { title: '篡改标题' }), 403);
    expectStatus(await lilei.client.post(`/api/candidates/${cSupplier.id}/publish`, {}), 403);

    // 原文出处必须逐字来自原文
    expectStatus(
      await fx.admin.post(`/api/candidates/${cQuote.id}/publish`, { originExcerpt: ['这句话并不存在于会议原文中'] }),
      400,
    );

    // 发布四条有效候选
    const publishIds = [cQuote.id, cSupplier.id, cExpo.id, cPlan.id];
    const itemIds: string[] = [];
    for (const cid of publishIds) {
      const r = ok(await fx.admin.post(`/api/candidates/${cid}/publish`, {}));
      assert.equal(r.idempotent, false);
      itemIds.push(r.itemId);
    }
    // 重复发布同一候选幂等，不新建事项、不重复派发
    const again = ok(await fx.admin.post(`/api/candidates/${cQuote.id}/publish`, { publicSummary: '重复请求不应覆盖' }));
    assert.equal(again.idempotent, true);
    assert.equal(again.itemId, itemIds[0]);

    const summary = ok(await fx.admin.get('/api/admin/summary'));
    assert.equal(summary.counts.items, 4);
    const publishedOutbox = fx.server.app.core.db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM notification_outbox WHERE event_type = 'published' AND channel = 'inapp'",
    )!.c;
    assert.equal(publishedOutbox, 4, '每个事项只派发一次发布通知');
    const publishedEvents = fx.server.app.core.db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM item_events WHERE type = 'published'`)!.c;
    assert.equal(publishedEvents, 4);

    // 发布后：草稿仅剩缺负责人的 1 条
    const after = ok(await fx.admin.get(`/api/meetings/${meeting.id}`));
    assert.equal(after.candidates.filter((c: any) => c.status === 'draft').length, 1);
    assert.equal(after.candidates.filter((c: any) => c.status === 'published').length, 4);
    assert.equal(after.publishedItems.length, 4);

    // 列表按角色可见：李雷负责 2 条，韩梅梅 1 条，张敏 1 条
    const ownedLilei = ok(await lilei.client.get('/api/items?scope=owned')).items;
    const ownedHan = ok(await han.client.get('/api/items?scope=owned')).items;
    const ownedAdmin = ok(await fx.admin.get('/api/items?scope=owned')).items;
    assert.equal(ownedLilei.length, 2);
    assert.equal(ownedHan.length, 1);
    assert.equal(ownedAdmin.length, 1);
  } finally {
    await fx.server.close();
    removeDir(fx.dataDir);
  }
});

test('阶段1：AI 验收通过自动办结、缺证转复核、退回重交保留历史、人工复核与不可读附件', async () => {
  const fx = await bootstrap();
  try {
    const lilei = fx.members['李雷'];
    const han = fx.members['韩梅梅'];
    const outsider = fx.members['王五'];
    const meeting = await createMeeting(fx.admin, {
      title: '交付验收周会',
      participantIds: [lilei.id, han.id],
    });
    const material = await uploadMinutes(
      fx.admin,
      meeting.id,
      '周会纪要.txt',
      [
        '请李雷负责提交报价单，2026-03-14前提交，验收标准：提交报价单；报价单金额与合同一致。',
        '请李雷负责联系供应商，2026-03-13前完成，验收标准：提供供应商确认函。',
        '请韩梅梅负责准备展会物料，2026-03-15前完成，验收标准：提交物料清单。',
      ].join('\n'),
    );
    await fx.server.drain();

    const detail = ok(await fx.admin.get(`/api/meetings/${meeting.id}`));
    const byKw = (kw: string) => detail.candidates.find((c: any) => String(c.requirement).includes(kw));
    const cQuote = byKw('报价单');
    const cSupplier = byKw('供应商');
    const cExpo = byKw('展会物料');
    assert.ok(cQuote && cSupplier && cExpo);
    const quoteItem = ok(await fx.admin.post(`/api/candidates/${cQuote.id}/publish`, {})).itemId;
    const supplierItem = ok(await fx.admin.post(`/api/candidates/${cSupplier.id}/publish`, {})).itemId;
    const expoItem = ok(await fx.admin.post(`/api/candidates/${cExpo.id}/publish`, {})).itemId;

    // ---- 报价单：v1 缺证 → review → 退回 → v2 完整证据 → 自动办结 ----
    const v1 = await submitEvidence(lilei.client, quoteItem, '已按要求提交报价单。');
    assert.equal(v1.version, 1);
    await fx.server.drain();
    let qDetail = ok(await fx.admin.get(`/api/items/${quoteItem}`));
    assert.equal(qDetail.item.status, 'pending_review');
    assert.equal(qDetail.submissions.length, 1);
    assert.equal(qDetail.submissions[0].status, 'pending_review');
    assert.equal(qDetail.submissions[0].aiResult.decision, 'review');
    assert.equal(qDetail.submissions[0].aiResult.criteria[0].met, true);
    assert.equal(qDetail.submissions[0].aiResult.criteria[1].met, false);
    assert.ok(qDetail.submissions[0].aiResult.doubts.length > 0);
    assert.equal(qDetail.permissions.canReview, true, '组织者默认为复核人');
    const ownerView = ok(await lilei.client.get(`/api/items/${quoteItem}`));
    assert.equal(ownerView.permissions.canReview, false, '负责人不能复核');

    // 非复核人不能复核
    expectStatus(await han.client.post(`/api/items/${quoteItem}/review`, { decision: 'close', note: '通过', submissionId: v1.submissionId }), 403);
    // 退回必须填原因
    expectStatus(await fx.admin.post(`/api/items/${quoteItem}/review`, { decision: 'return', note: '', submissionId: v1.submissionId }), 400);
    const returned = ok(await fx.admin.post(`/api/items/${quoteItem}/review`, {
      decision: 'return',
      note: '请补充报价单金额与合同一致的说明',
      submissionId: v1.submissionId,
    }));
    assert.equal(returned.decision, 'return');
    qDetail = ok(await fx.admin.get(`/api/items/${quoteItem}`));
    assert.equal(qDetail.item.status, 'in_progress');
    const ownerAfterReturn = ok(await lilei.client.get(`/api/items/${quoteItem}`));
    assert.equal(ownerAfterReturn.permissions.canSubmit, true);
    assert.equal(ownerAfterReturn.permissions.canReview, false);

    fx.clock.current = new Date(fx.clock.current.getTime() + 3600_000);
    const v2 = await submitEvidence(lilei.client, quoteItem, '已提交报价单。报价单金额12000元核对无误，合同一致。', [
      { name: '报价单.txt', content: '报价单金额12000元，与合同一致。', type: 'text/plain' },
    ]);
    assert.equal(v2.version, 2);
    await fx.server.drain();
    qDetail = ok(await fx.admin.get(`/api/items/${quoteItem}`));
    assert.equal(qDetail.item.status, 'done');
    assert.equal(qDetail.item.closeReason, 'ai_accepted');
    assert.equal(qDetail.submissions.length, 2, '退回与重交历史都保留');
    const s1 = qDetail.submissions.find((s: any) => s.version === 1);
    const s2 = qDetail.submissions.find((s: any) => s.version === 2);
    assert.equal(s1.status, 'returned');
    assert.equal(s1.reviewResult.decision, 'return');
    assert.equal(s1.isLatest, false);
    assert.equal(s2.status, 'accepted');
    assert.equal(s2.isLatest, true);
    assert.equal(s2.aiResult.decision, 'pass');
    assert.ok(s2.aiResult.criteria.every((c: any) => c.met && c.evidence.length > 0));
    // 证据引用必须逐字可定位
    for (const c of s2.aiResult.criteria) {
      for (const ev of c.evidence) {
        const hay = s2.note + '\n报价单.txt\n' + (s2.evidence.find((e: any) => e.kind === 'file')?.textContent ?? '');
        assert.ok(hay.includes(ev.quote), `证据引用应在材料中逐字出现：${ev.quote}`);
      }
    }
    const fileEv = s2.evidence.find((e: any) => e.kind === 'file');
    assert.ok(fileEv);
    assert.equal(fileEv.extractable, true);
    assert.match(fileEv.textContent, /报价单金额12000元/);

    // ---- 供应商：矛盾表述 → review → 人工复核办结 ----
    await submitEvidence(lilei.client, supplierItem, '已联系供应商，但尚未提供供应商确认函。');
    await fx.server.drain();
    let sDetail = ok(await fx.admin.get(`/api/items/${supplierItem}`));
    assert.equal(sDetail.item.status, 'pending_review');
    const supSub = sDetail.submissions[0];
    assert.equal(supSub.aiResult.decision, 'review');
    assert.ok(supSub.aiResult.doubts.some((d: string) => /矛盾|尚未/.test(d)));
    const closed = ok(await fx.admin.post(`/api/items/${supplierItem}/review`, {
      decision: 'close',
      note: '人工核对邮件记录后确认通过',
      submissionId: supSub.id,
    }));
    assert.equal(closed.decision, 'close');
    sDetail = ok(await fx.admin.get(`/api/items/${supplierItem}`));
    assert.equal(sDetail.item.status, 'done');
    assert.equal(sDetail.item.closeReason, 'review_closed');
    assert.equal(sDetail.submissions[0].status, 'accepted');
    assert.equal(sDetail.submissions[0].reviewResult.note, '人工核对邮件记录后确认通过');
    await fx.server.app.core.notifications.dispatchPending();
    const lileiNotifs = ok(await lilei.client.get('/api/notifications')).notifications;
    assert.ok(lileiNotifs.some((n: any) => n.type === 'item_done' && String(n.body).includes('复核人已确认验收通过')));

    // ---- 展会物料：不可读附件强制转人工复核 ----
    await submitEvidence(han.client, expoItem, '已提交展会物料清单。', [
      { name: '物料清单.pdf', content: '这不是一个有效的 PDF 文件', type: 'application/pdf' },
    ]);
    await fx.server.drain();
    const eDetail = ok(await fx.admin.get(`/api/items/${expoItem}`));
    assert.equal(eDetail.item.status, 'pending_review');
    const expoSub = eDetail.submissions[0];
    assert.equal(expoSub.aiResult.decision, 'review');
    assert.ok(expoSub.aiResult.doubts.some((d: string) => d.includes('附件无法读取')));
    assert.equal(expoSub.aiResult.criteria[0].met, true, '文本证据本身满足标准，但不可读附件仍强制复核');
    const badPdf = expoSub.evidence.find((e: any) => e.kind === 'file');
    assert.equal(badPdf.extractable, false);
    assert.ok(badPdf.extractError);

    // ---- 权限与公开摘要、反馈审核 ----
    // 未参会账号：页面数据、文件下载、通知全部拒绝
    expectStatus(await outsider.client.get(`/api/items/${quoteItem}`), 403);
    expectStatus(await outsider.client.get(`/api/meetings/${meeting.id}`), 403);
    const qMats = ok(await fx.admin.get(`/api/meetings/${meeting.id}`)).materials;
    expectStatus(await outsider.client.get(`/api/materials/${qMats[0].id}/file`), 403);
    expectStatus(await outsider.client.get(`/api/evidence/${fileEv.id}/download`), 403);
    expectStatus(await outsider.client.post(`/api/items/${quoteItem}/feedback`, { content: '越权反馈' }), 403);
    const outsiderMeetings = ok(await outsider.client.get('/api/meetings')).meetings;
    assert.equal(outsiderMeetings.length, 0);
    assert.equal(ok(await outsider.client.get('/api/notifications')).notifications.length, 0);
    assert.equal(ok(await outsider.client.get('/api/items?scope=owned')).items.length, 0);

    // 参会但非负责人/组织者/复核人：只看到公开摘要与进度确认时间
    const hanPublic = ok(await han.client.get(`/api/items/${quoteItem}`));
    assert.equal(hanPublic.accessLevel, 'public');
    assert.equal(typeof hanPublic.title, 'string');
    assert.equal(typeof hanPublic.publicSummary, 'string');
    assert.equal(typeof hanPublic.progressConfirmedAt, 'string');
    assert.equal(hanPublic.requirement, undefined);
    assert.equal(hanPublic.ownerName, undefined);
    assert.equal(hanPublic.acceptanceCriteria, undefined);
    assert.equal(hanPublic.submissions, undefined);
    assert.equal(hanPublic.item, undefined);
    expectStatus(await han.client.get(`/api/evidence/${fileEv.id}/download`), 403);
    // 组织者与负责人可下载附件
    const dlByReviewer = await fx.admin.get(`/api/evidence/${fileEv.id}/download`);
    assert.equal(dlByReviewer.status, 200);
    assert.match(dlByReviewer.buffer.toString('utf8'), /报价单金额12000元/);
    const dlByOwner = await lilei.client.get(`/api/evidence/${fileEv.id}/download`);
    assert.equal(dlByOwner.status, 200);

    // 参会人反馈 → 审核前公开摘要不变、不外发 → 采纳后生成新版本与进度确认时间
    const beforePublic = ok(await han.client.get(`/api/items/${quoteItem}`));
    const fb = ok(await han.client.post(`/api/items/${quoteItem}/feedback`, {
      content: '报价单已完成，请更新公开进展',
      suggestedSummary: '报价单已提交并通过验收，等待归档。',
    }));
    assert.equal(fb.status, 'pending');
    const stillPublic = ok(await han.client.get(`/api/items/${quoteItem}`));
    assert.equal(stillPublic.publicSummary, beforePublic.publicSummary, '未审核反馈不能改变公开摘要');
    let qFull = ok(await fx.admin.get(`/api/items/${quoteItem}`));
    assert.equal(qFull.publicSummaries.length, 1);
    assert.equal(qFull.feedback.length, 1);
    assert.equal(qFull.feedback[0].status, 'pending');
    expectStatus(await lilei.client.post(`/api/feedback/${fb.id}/review`, { decision: 'approve' }), 403);

    fx.clock.current = new Date(fx.clock.current.getTime() + 3600_000);
    const approved = ok(await fx.admin.post(`/api/feedback/${fb.id}/review`, {
      decision: 'approve',
      summary: '报价单已提交并完成验收。',
    }));
    assert.equal(approved.status, 'approved');
    assert.equal(approved.summaryVersion, 2);
    const afterPublic = ok(await han.client.get(`/api/items/${quoteItem}`));
    assert.equal(afterPublic.publicSummary, '报价单已提交并完成验收。');
    assert.notEqual(afterPublic.progressConfirmedAt, beforePublic.progressConfirmedAt, '确认进度后应刷新进度确认时间');
    qFull = ok(await fx.admin.get(`/api/items/${quoteItem}`));
    assert.equal(qFull.publicSummaries.length, 2);
    assert.equal(qFull.publicSummaries[0].version, 2);
    assert.equal(qFull.publicSummaries[0].approvedByName, '张敏');
    assert.equal(qFull.feedback[0].status, 'approved');
    const hanNotifs = ok(await han.client.get('/api/notifications')).notifications;
    assert.ok(hanNotifs.some((n: any) => n.type === 'feedback_approved'));
  } finally {
    await fx.server.close();
    removeDir(fx.dataDir);
  }
});
