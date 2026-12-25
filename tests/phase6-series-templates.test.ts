import test from 'node:test';
import assert from 'node:assert/strict';
import { unzipSync } from 'fflate';
import {
  advanceClock,
  bootstrap,
  createMeeting,
  expectStatus,
  fileForm,
  ok,
  uploadMinutes,
} from './helpers.ts';
import { extractDocxText } from '../server/src/lib/docparse.ts';

async function drainWithClock(f: Awaited<ReturnType<typeof bootstrap>>, rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    advanceClock(f.clock, 10_000);
    await f.server.drain(10);
  }
}

test('阶段6·轻量版：预置示例「公司经理办公会」红头模板，会议系列/模板仅管理员有定义权限', async (t) => {
  const f = await bootstrap();
  t.after(async () => { await f.server.close(); });

  const sAdmin = ok(await f.admin.get('/api/series'));
  assert.equal(sAdmin.series.length, 1, '只预置一个示例会议系列');
  assert.equal(sAdmin.series[0].name, '公司经理办公会');
  assert.equal(sAdmin.series[0].redhead_title, '公司经理办公会纪要');

  const tAll = ok(await f.admin.get('/api/minutes-templates'));
  const ids = tAll.templates.map((x: any) => x.id).sort();
  assert.deepEqual(ids, ['tpl-demo-manager-office-red', 'tpl-general'], '内置国标通用模板与示例红头模板，不含旧 10 套预置模板');

  const li = f.members['李雷'].client;
  const sMember = ok(await li.get('/api/series'));
  assert.ok(sMember.series.some((x: any) => x.name === '公司经理办公会'), '普通成员建会时可选中示例系列');
  assert.equal(sMember.series[0].canManage, false, '普通成员对系列无管理权限');
  const tMember = ok(await li.get('/api/minutes-templates'));
  assert.ok(tMember.templates.some((x: any) => x.id === 'tpl-demo-manager-office-red'));
  assert.ok(tMember.templates.every((x: any) => x.canManage === false), '普通成员对模板无管理权限');

  expectStatus(await li.post('/api/series', { name: '越权系列' }), 403);
  expectStatus(await li.put(`/api/series/${sAdmin.series[0].id}`, { name: '越权改名' }), 403);
  expectStatus(await li.del(`/api/series/${sAdmin.series[0].id}`), 403);
  expectStatus(await li.post('/api/minutes-templates', { name: '越权模板' }), 403);
  expectStatus(await li.put('/api/minutes-templates/tpl-demo-manager-office-red', { promptText: 'x' }), 403);
  expectStatus(await li.put('/api/minutes-templates/tpl-general', { promptText: 'x' }), 403);
  expectStatus(await li.del('/api/minutes-templates/tpl-demo-manager-office-red'), 403);
  expectStatus(await li.post('/api/minutes-templates/extract', { pastedText: '会议研究了年度预算安排。'.repeat(20) }), 403);
  expectStatus(await li.postForm('/api/minutes-templates/tpl-general/master', fileForm('file', 'm.docx', Buffer.from('x'))), 403);
});

test('阶段6·轻量版：管理员保留完整系列与模板定义能力（CRUD、默认模板、提炼接口）', async (t) => {
  const f = await bootstrap();
  t.after(async () => { await f.server.close(); });

  const upd = ok(await f.admin.put('/api/series/ms-demo-manager-office', {
    redheadTitle: '某集团经理办公会纪要',
    docNoPrefix: '〔2026〕',
    issueDept: '集团办公室',
  }));
  assert.equal(upd.series.redhead_title, '某集团经理办公会纪要');
  assert.equal(upd.series.default_template_id, 'tpl-demo-manager-office-red');

  const s = ok(await f.admin.post('/api/series', { name: '安全生产委员会', description: '季度安委会' })).series;
  const tpl = ok(await f.admin.post('/api/minutes-templates', {
    seriesId: s.id,
    name: '安委会专题纪要（测试）',
    description: '测试自定义模板',
    isDefault: true,
    spec: { groupMode: 'none', itemNumber: 'parenCn', itemTitleRole: 'black', titleMode: 'titleOnly', redheadEnabled: false },
    promptText: '测试编写要求',
  })).template;
  assert.equal(tpl.seriesId, s.id);
  assert.equal(tpl.isDefault, true);
  assert.equal(ok(await f.admin.get('/api/minutes-templates')).templates.find((x: any) => x.id === tpl.id).canManage, true);

  const sAfter = ok(await f.admin.get('/api/series')).series.find((x: any) => x.id === s.id);
  assert.equal(sAfter.default_template_id, tpl.id, '设置默认模板后同步系列默认模板');

  const draft = ok(await f.admin.post('/api/minutes-templates/extract', {
    pastedText: 'XX公司安全生产会议纪要\n一、会议基本情况\n2026年3月10日，张三主持安全会议。\n二、议定事项\n（一）加强隐患排查治理，由安全部负责，3月底前完成。\n出席：张三、李四。',
  }));
  assert.ok(draft.draft && draft.draft.name, '样例提炼应返回模板草稿');

  expectStatus(await f.admin.del('/api/minutes-templates/tpl-general'), 400);
  ok(await f.admin.del(`/api/minutes-templates/${tpl.id}`));
  ok(await f.admin.del(`/api/series/${s.id}`));
  const sFinal = ok(await f.admin.get('/api/series'));
  assert.equal(sFinal.series.length, 1, '示例系列仍在，临时系列已删除');
});

test('阶段6·轻量版：公司经理办公会默认生成带红头纪要，普通成员建会也可使用；无系列用国标通用模板', async (t) => {
  const f = await bootstrap();
  t.after(async () => { await f.server.close(); });

  const li = f.members['李雷'];
  const m = await createMeeting(li.client, {
    title: '公司三月份经理办公会',
    seriesId: 'ms-demo-manager-office',
    participantIds: [li.id, f.members['韩梅梅'].id],
  });
  await uploadMinutes(li.client, m.id, 'minutes.txt', '一、年度预算编制。请韩梅梅牵头核对各部门预算草案，3月20日前完成。\n二、安全巡检。由李雷组织春季安全大检查，下周提交报告。');

  const gen = await li.client.post(`/api/meetings/${m.id}/minutes/generate`, { engine: 'rule' });
  assert.equal(gen.status, 202);
  await drainWithClock(f, 4);
  const view = ok(await li.client.get(`/api/meetings/${m.id}/minutes`));
  assert.equal(view.minutes.status, 'ready', view.minutes.errorMessage);
  assert.equal(view.minutes.templateId, 'tpl-demo-manager-office-red', '经理办公会默认套用红头模板');
  assert.equal(view.minutes.spec.redheadEnabled, true);
  assert.equal(view.minutes.doc.redheadTitle, '公司经理办公会纪要');
  assert.ok(view.availableTemplates.some((x: any) => x.id === 'tpl-general'), '组织者仍可在下拉中切换通用模板');

  const docxRes = await li.client.get(`/api/meetings/${m.id}/minutes/export?format=docx`);
  assert.equal(docxRes.status, 200);
  const text = extractDocxText(docxRes.buffer).text;
  assert.ok(text.includes('公司经理办公会纪要'), '导出 Word 含红头标题');
  const xml = new TextDecoder('utf-8').decode(unzipSync(new Uint8Array(docxRes.buffer))['word/document.xml']);
  assert.ok(xml.includes('FF0000'), '导出 Word 含红色红头字色');

  const m2 = await createMeeting(f.admin, { title: '临时专题协调会', participantIds: [f.adminUser.id] });
  await uploadMinutes(f.admin, m2.id, 'minutes.txt', '临时协调会：由韩梅梅于3月18日前提交预算说明。');
  ok(await f.admin.post(`/api/meetings/${m2.id}/minutes/generate`, { engine: 'rule' }));
  await drainWithClock(f, 4);
  const v2 = ok(await f.admin.get(`/api/meetings/${m2.id}/minutes`));
  assert.equal(v2.minutes.templateId, 'tpl-general');
});

test('阶段6·轻量版：督办「一张图」全员登录可见（含非管理员/非参会人）且统计准确', async (t) => {
  const f = await bootstrap();
  t.after(async () => { await f.server.close(); });

  const anon = await fetch(`${f.server.baseUrl}/api/board`);
  assert.equal(anon.status, 401, '未登录不可访问一张图');

  const db = f.server.app.core.db;
  const nowIso = new Date(f.clock.current.getTime()).toISOString();
  db.run('INSERT INTO teams(id, name, description, created_at) VALUES(?, ?, ?, ?)', 'team-office', '综合办公室', '', nowIso);
  const m = await createMeeting(f.admin, {
    title: '一张图验证会',
    teamId: 'team-office',
    participantIds: [f.adminUser.id, f.members['韩梅梅'].id],
  });

  const base = {
    owner_id: f.members['韩梅梅'].id,
    organizer_id: f.adminUser.id,
    source_meeting_id: m.id,
    created_at: nowIso,
    updated_at: nowIso,
  };
  const insert = (id: string, title: string, status: string, due: string, closed: string | null) => {
    db.run(
      `INSERT INTO items(id, title, requirement, owner_id, organizer_id, original_due_date, due_date, status, source_meeting_id, closed_at, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, title, '测试要求', base.owner_id, base.organizer_id, due, due, status, base.source_meeting_id, closed, base.created_at, base.updated_at,
    );
  };
  insert('it_board_done', '按期完成事项', 'done', '2026-03-09', '2026-03-08T10:00:00.000Z');
  insert('it_board_overdue', '逾期未完成事项', 'in_progress', '2026-03-05', null);
  insert('it_board_review', '待复核事项', 'pending_review', '2026-03-12', null);

  const stranger = f.members['王五'];
  const b = ok(await stranger.client.get('/api/board'));
  assert.equal(b.totals.items, 3);
  assert.equal(b.totals.done, 1);
  assert.equal(b.totals.overdue, 1);
  assert.equal(b.totals.pendingReview, 1);
  assert.equal(b.totals.closeRate, 33);
  assert.equal(b.totals.onTimeRate, 100);
  assert.equal(b.segments.reduce((s: number, x: any) => s + x.count, 0), 3);
  assert.ok(b.byTeam.some((x: any) => x.name === '综合办公室' && x.total === 3));
  assert.equal(b.overdueList.length, 1);
  assert.equal(b.overdueList[0].title, '逾期未完成事项');
  assert.equal(b.overdueList[0].overdueDays, 5);

  expectStatus(await stranger.client.get('/api/items/it_board_done'), 403);
  const bAdmin = ok(await f.admin.get('/api/board'));
  assert.equal(bAdmin.totals.items, 3);
});
