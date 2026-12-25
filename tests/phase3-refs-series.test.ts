import test from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceClock,
  bootstrap,
  createMeeting,
  expectStatus,
  ok,
  removeDir,
  submitEvidence,
} from './helpers.ts';
import type { Client, Fixture } from './helpers.ts';

async function publishCandidate(
  fx: Fixture,
  meetingId: string,
  input: { title: string; ownerId: string; dueDate: string; publicSummary?: string; criteria?: string[] },
): Promise<string> {
  const cand = ok(
    await fx.admin.post(`/api/meetings/${meetingId}/candidates`, {
      title: input.title,
      requirement: `要求：${input.title}`,
      ownerUserId: input.ownerId,
      dueDate: input.dueDate,
      acceptanceCriteria: input.criteria ?? ['提交报价单'],
      publicSummary: input.publicSummary ?? `【公开】${input.title}`,
    }),
  ).candidate;
  return ok(await fx.admin.post(`/api/candidates/${cand.id}/publish`, {})).itemId;
}

test('阶段3：会议系列、跨会引用候选排序与去重、摘要版本与进度确认时间、被引用事项公开可见', async () => {
  const fx = await bootstrap({ users: [{ username: 'lilei', displayName: '李雷' }, { username: 'hanmeimei', displayName: '韩梅梅' }, { username: 'wangwu', displayName: '王五' }] });
  try {
    const lilei = fx.members['李雷'];
    const han = fx.members['韩梅梅'];
    const wang = fx.members['王五'];
    const adminId = fx.adminUser.id;

    // 两个会议系列：S1 产品周会（李雷、韩梅梅参会），S2 供应商例会（王五参会）
    const s1 = ok(await fx.admin.post('/api/series', { name: '产品周会', description: '每周同步' })).series;
    const s2 = ok(await fx.admin.post('/api/series', { name: '供应商例会' })).series;
    assert.equal(s1.name, '产品周会');

    const meetingA = await createMeeting(fx.admin, { title: '产品周会 A', seriesId: s1.id, participantIds: [lilei.id, han.id] });
    const meetingB = await createMeeting(fx.admin, { title: '产品周会 B', seriesId: s1.id, participantIds: [lilei.id, han.id] });
    const meetingC = await createMeeting(fx.admin, { title: '供应商例会 C', seriesId: s2.id, participantIds: [wang.id] });
    const meetingD = await createMeeting(fx.admin, { title: '临时沟通 D', participantIds: [wang.id] });

    // 轻量版：系列由管理员统一定义，全员建会时可见可选但无管理权限；会议与事项详情权限不变
    const adminSeries = ok(await fx.admin.get('/api/series')).series.map((s: any) => s.id);
    assert.ok(adminSeries.includes(s1.id) && adminSeries.includes(s2.id));
    const leeList = ok(await lilei.client.get('/api/series')).series;
    const leeSeries = leeList.map((s: any) => s.id);
    assert.ok(leeSeries.includes(s1.id));
    assert.ok(leeSeries.includes(s2.id), '管理员定义的官方系列普通成员建会可选');
    assert.ok(leeList.every((s: any) => s.canManage === false), '普通成员对任何系列均无管理权限');
    expectStatus(await lilei.client.post('/api/series', { name: '成员私有系列' }), 403);
    const wangSeries = ok(await wang.client.get('/api/series')).series.map((s: any) => s.id);
    assert.ok(wangSeries.includes(s2.id) && wangSeries.includes(s1.id));

    // 往期事项与外部事项
    const iA1 = await publishCandidate(fx, meetingA.id, {
      title: '整理报价单',
      ownerId: lilei.id,
      dueDate: '2026-03-20',
      publicSummary: '【公开】A 报价单 v1',
    });
    const iA2 = await publishCandidate(fx, meetingA.id, {
      title: '更新项目计划',
      ownerId: han.id,
      dueDate: '2026-03-18',
      publicSummary: '【公开】A 项目计划 v1',
    });
    // 已办结事项不应进入跨会引用候选
    const iADone = await publishCandidate(fx, meetingA.id, {
      title: '已完成事项',
      ownerId: lilei.id,
      dueDate: '2026-03-10',
      criteria: ['提交报价单'],
    });
    await submitEvidence(lilei.client, iADone, '已提交报价单', []);
    await fx.server.drain();
    assert.equal(ok(await lilei.client.get(`/api/items/${iADone}`)).item.status, 'done', '已完成事项应自动办结');

    const iB1 = await publishCandidate(fx, meetingB.id, { title: '本会议事项', ownerId: lilei.id, dueDate: '2026-03-19' });
    const iC1 = await publishCandidate(fx, meetingC.id, { title: '外部系列事项', ownerId: wang.id, dueDate: '2026-03-16' });
    const iD1 = await publishCandidate(fx, meetingD.id, { title: '临时会议事项', ownerId: wang.id, dueDate: '2026-03-17' });

    // 跨会引用候选：排除本会议与已办结，同系列优先，再按截止日期排序
    const cands = ok(await fx.admin.get(`/api/meetings/${meetingB.id}/ref-candidates`)).items;
    assert.deepEqual(
      cands.map((c: any) => c.id),
      [iA2, iA1, iC1, iD1],
      '同系列事项应排在前面，且按截止日期升序',
    );
    const byId = (id: string) => cands.find((c: any) => c.id === id);
    assert.equal(byId(iA1).sameSeries, true);
    assert.equal(byId(iA1).priority, 0);
    assert.equal(byId(iA1).sourceMeetingId, meetingA.id);
    assert.equal(byId(iA1).sourceMeetingTitle, '产品周会 A');
    assert.equal(byId(iA1).sourceSeriesId, s1.id);
    assert.equal(byId(iA1).ownerName, '李雷');
    assert.equal(byId(iA2).sameSeries, true);
    assert.equal(byId(iC1).sameSeries, false);
    assert.equal(byId(iC1).priority, 1);
    assert.equal(byId(iC1).sourceSeriesId, s2.id);
    assert.equal(byId(iD1).sameSeries, false);
    assert.equal(byId(iD1).sourceSeriesId, null);
    assert.equal(cands.some((c: any) => c.id === iB1), false, '不能引用本会议自身事项');
    assert.equal(cands.some((c: any) => c.id === iADone), false, '已办结事项不可引用');
    // 仅会议组织者可查看候选与添加引用
    expectStatus(await lilei.client.get(`/api/meetings/${meetingB.id}/ref-candidates`), 403);

    // 被引用前：王五无任何访问权限
    expectStatus(await wang.client.get(`/api/items/${iA1}`), 403);
    expectStatus(await wang.client.get(`/api/meetings/${meetingA.id}`), 403);

    // 引用不传摘要：沿用当前最新版本快照
    const refB = ok(await fx.admin.post(`/api/meetings/${meetingB.id}/refs`, { itemId: iA1 })).ref;
    assert.equal(refB.summary_snapshot, '【公开】A 报价单 v1');
    const confirmedV1 = refB.progress_confirmed_at;
    assert.ok(confirmedV1);
    const detailV1 = ok(await lilei.client.get(`/api/items/${iA1}`));
    assert.equal(detailV1.item.progressConfirmedAt, confirmedV1);
    assert.equal(detailV1.publicSummaries.length, 1);
    assert.equal(detailV1.publicSummaries[0].version, 1);

    // 重复引用冲突；本会议事项不可引用；不存在事项 404；非组织者不可添加
    const dup = expectStatus(await fx.admin.post(`/api/meetings/${meetingB.id}/refs`, { itemId: iA1 }), 409);
    assert.equal(dup.error.code, 'ref_exists');
    const own = expectStatus(await fx.admin.post(`/api/meetings/${meetingB.id}/refs`, { itemId: iB1 }), 400);
    assert.match(own.error.message, /不能引用本会议/);
    expectStatus(await fx.admin.post(`/api/meetings/${meetingB.id}/refs`, { itemId: 'i_not_exist' }), 404);
    expectStatus(await lilei.client.post(`/api/meetings/${meetingB.id}/refs`, { itemId: iA2 }), 403);

    // 已引用后候选列表排除 iA1；会议详情 refs 展示快照
    const candsAfter = ok(await fx.admin.get(`/api/meetings/${meetingB.id}/ref-candidates`)).items;
    assert.equal(candsAfter.some((c: any) => c.id === iA1), false);
    const detailB = ok(await fx.admin.get(`/api/meetings/${meetingB.id}`));
    const refViewB = detailB.refs.find((r: any) => r.itemId === iA1);
    assert.ok(refViewB);
    assert.equal(refViewB.itemTitle, '整理报价单');
    assert.equal(refViewB.itemStatus, 'in_progress');
    assert.equal(refViewB.summary, '【公开】A 报价单 v1');
    assert.equal(refViewB.progressConfirmedAt, confirmedV1);
    assert.equal(refViewB.sourceMeetingTitle, '产品周会 A');
    assert.equal(refViewB.addedBy, adminId);
    assert.ok(refViewB.createdAt);

    // 引用到 C（王五参会）并改摘要：生成新版本、更新进度确认时间，不影响 B 的旧快照
    advanceClock(fx.clock, 30 * 60 * 1000);
    const newSummary = '最新进展：报价单已提交客户确认';
    const refC = ok(await fx.admin.post(`/api/meetings/${meetingC.id}/refs`, { itemId: iA1, summary: newSummary })).ref;
    assert.equal(refC.summary_snapshot, newSummary);
    assert.notEqual(refC.progress_confirmed_at, confirmedV1);

    const detailFull = ok(await lilei.client.get(`/api/items/${iA1}`));
    assert.equal(detailFull.item.publicSummary, newSummary);
    assert.equal(detailFull.item.progressConfirmedAt, refC.progress_confirmed_at);
    assert.equal(detailFull.item.publicSummaryUpdatedAt, refC.progress_confirmed_at);
    assert.equal(detailFull.publicSummaries.length, 2);
    assert.equal(detailFull.publicSummaries[0].version, 2);
    assert.equal(detailFull.publicSummaries[0].summary, newSummary);
    assert.equal(detailFull.publicSummaries[0].approvedByName, '张敏');
    assert.equal(detailFull.publicSummaries[0].progressConfirmedAt, refC.progress_confirmed_at);
    assert.equal(detailFull.publicSummaries[1].version, 1);
    assert.equal(detailFull.publicSummaries[1].summary, '【公开】A 报价单 v1');
    const refViewInItem = (mid: string) => detailFull.references.find((r: any) => r.meetingId === mid);
    assert.equal(refViewInItem(meetingB.id).summary, '【公开】A 报价单 v1');
    assert.equal(refViewInItem(meetingB.id).progressConfirmedAt, confirmedV1);
    assert.equal(refViewInItem(meetingC.id).summary, newSummary);
    assert.equal(refViewInItem(meetingC.id).progressConfirmedAt, refC.progress_confirmed_at);
    // 会议 B 的引用快照保持旧版本不变
    const detailB2 = ok(await fx.admin.get(`/api/meetings/${meetingB.id}`));
    assert.equal(detailB2.refs.find((r: any) => r.itemId === iA1).summary, '【公开】A 报价单 v1');

    // 再引用到 D 不传摘要：沿用最新版本 v2，不新建版本
    const refD = ok(await fx.admin.post(`/api/meetings/${meetingD.id}/refs`, { itemId: iA1 })).ref;
    assert.equal(refD.summary_snapshot, newSummary);
    assert.equal(refD.progress_confirmed_at, refC.progress_confirmed_at);
    assert.equal(ok(await lilei.client.get(`/api/items/${iA1}`)).publicSummaries.length, 2);

    // 王五通过引用会议 C/D 只能看到公开摘要与引用列表，仍不能看完整详情或访问源会议
    const pub = expectStatus(await wang.client.get(`/api/items/${iA1}`), 200);
    assert.equal(pub.accessLevel, 'public');
    assert.equal(pub.title, '整理报价单');
    assert.equal(pub.status, 'in_progress');
    assert.equal(pub.publicSummary, newSummary);
    assert.equal(pub.progressConfirmedAt, refC.progress_confirmed_at);
    assert.equal(pub.item, undefined);
    assert.equal(pub.requirement, undefined);
    assert.equal(pub.ownerName, undefined);
    assert.equal(pub.acceptanceCriteria, undefined);
    assert.equal(pub.submissions, undefined);
    const pubRefs = pub.references;
    assert.ok(Array.isArray(pubRefs));
    assert.equal(pubRefs.find((r: any) => r.meetingId === meetingC.id).summary, newSummary);
    assert.equal(pubRefs.find((r: any) => r.meetingId === meetingC.id).meetingTitle, '供应商例会 C');
    assert.equal(pubRefs.find((r: any) => r.meetingId === meetingB.id).summary, '【公开】A 报价单 v1');
    expectStatus(await wang.client.get(`/api/meetings/${meetingA.id}`), 403);

    // 参会人（韩梅梅）对 A 的公开查看为 public；李雷是负责人所以为 full
    const hanView = expectStatus(await han.client.get(`/api/items/${iA1}`), 200);
    assert.equal(hanView.accessLevel, 'public');
    assert.equal(hanView.publicSummary, newSummary);
    const leeView = expectStatus(await lilei.client.get(`/api/items/${iA1}`), 200);
    assert.equal(leeView.accessLevel, 'full');

    // 王五提交反馈（未确认前公开摘要不变），指定本会议之外的会议应拒绝
    expectStatus(await wang.client.post(`/api/items/${iA1}/feedback`, { content: '越权反馈', meetingId: meetingA.id }), 403);
    const fb = expectStatus(
      await wang.client.post(`/api/items/${iA1}/feedback`, {
        content: '客户确认报价单，可以关闭',
        suggestedSummary: '【公开】最终：报价单已获客户确认',
      }),
      201,
    );
    assert.equal(fb.status, 'pending');
    assert.equal(fb.meetingId, meetingC.id, '未指定会议时应归属引用该事项且本人可访问的会议');
    assert.equal(ok(await han.client.get(`/api/items/${iA1}`)).publicSummary, newSummary, '未审核反馈不得改变公开摘要');
    // 非组织者不能审核反馈
    expectStatus(await wang.client.post(`/api/feedback/${fb.id}/review`, { decision: 'approve' }), 403);

    // 组织者采纳反馈：生成版本 3，刷新公开摘要与进度确认时间；既有引用快照保持不变
    advanceClock(fx.clock, 10 * 60 * 1000);
    const reviewed = ok(
      await fx.admin.post(`/api/feedback/${fb.id}/review`, {
        decision: 'approve',
        summary: '【公开】最终：报价单已获客户确认',
        note: '已核对客户邮件',
      }),
    );
    assert.equal(reviewed.summaryVersion, 3);
    const detailV3 = ok(await lilei.client.get(`/api/items/${iA1}`));
    assert.equal(detailV3.item.publicSummary, '【公开】最终：报价单已获客户确认');
    assert.equal(detailV3.publicSummaries.length, 3);
    assert.equal(detailV3.publicSummaries[0].version, 3);
    assert.equal(detailV3.publicSummaries[0].summary, '【公开】最终：报价单已获客户确认');
    assert.notEqual(detailV3.item.progressConfirmedAt, refC.progress_confirmed_at);
    assert.equal(detailFull.references.find((r: any) => r.meetingId === meetingC.id).summary, newSummary);
    // 王五的公开视图同步为最新摘要与确认时间
    const pubV3 = ok(await wang.client.get(`/api/items/${iA1}`));
    assert.equal(pubV3.publicSummary, '【公开】最终：报价单已获客户确认');
    assert.equal(pubV3.progressConfirmedAt, detailV3.item.progressConfirmedAt);
    // 反馈审核后会议引用快照仍为当时值
    const detailB3 = ok(await fx.admin.get(`/api/meetings/${meetingB.id}`));
    assert.equal(detailB3.refs.find((r: any) => r.itemId === iA1).summary, '【公开】A 报价单 v1');

    // 新会议 E 引用同一事项不传摘要：取最新 v3，不再增加版本
    const meetingE = await createMeeting(fx.admin, { title: '产品周会 E', seriesId: s1.id, participantIds: [lilei.id, han.id] });
    const refE = ok(await fx.admin.post(`/api/meetings/${meetingE.id}/refs`, { itemId: iA1 })).ref;
    assert.equal(refE.summary_snapshot, '【公开】最终：报价单已获客户确认');
    assert.equal(refE.progress_confirmed_at, detailV3.item.progressConfirmedAt);
    assert.equal(ok(await lilei.client.get(`/api/items/${iA1}`)).publicSummaries.length, 3);
  } finally {
    await fx.server.close();
    removeDir(fx.dataDir);
  }
});
