import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  advanceClock,
  bootstrap,
  createMeeting,
  expectStatus,
  fileForm,
  ok,
  parseOpenAIUserInput,
  startOpenAIMock,
  toneWav,
  uploadAudio,
  uploadMinutes,
} from './helpers.ts';
import { unzipSync } from 'fflate';
import { extractDocxText } from '../server/src/lib/docparse.ts';
import { buildDocx } from '../server/src/lib/docxgen.ts';

async function drainWithClock(f: Awaited<ReturnType<typeof bootstrap>>, rounds = 10) {
  for (let i = 0; i < rounds; i++) {
    advanceClock(f.clock, 10_000);
    await f.server.drain(10);
  }
}

function meetingMinutesFixture() {
  return [
    { startMs: 0, endMs: 6000, text: '各位好，今天在三楼会议室召开设备保障专题协调会，会议由张敏主持，下面明确分工。' },
    { startMs: 6500, endMs: 11000, text: '关于一号泵房备件库存的问题，目前整体比较平稳。' },
    { startMs: 11500, endMs: 19000, text: '请李雷负责一号泵房的备件清点，明天之前提交核对表。验收标准：备件核对表、库管签字确认' },
    { startMs: 19500, endMs: 25000, text: '下面讨论危化品仓库的安全巡检安排，请韩梅梅负责整理安全巡检照片，后天之前上传到共享目录。验收标准：安全巡检照片、整改记录单' },
    { startMs: 26000, endMs: 32000, text: '办公用品采购本周暂不安排，不需要单独购买。厂区西门修路大家开车注意绕行。' },
  ];
}

async function startFakeTranscriptionServer() {
  const segs = meetingMinutesFixture();
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ segments: segs.map((s) => ({ start: s.startMs / 1000, end: s.endMs / 1000, text: s.text })) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

test('阶段5：音频转写完成后自动生成标准格式会议纪要（通用兜底模板），并可导出真实 DOCX', async (t) => {
  const trServer = await startFakeTranscriptionServer();
  const f = await bootstrap();
  t.after(async () => { await trServer.close(); await f.server.close(); });

  ok(await f.admin.put('/api/admin/settings/transcription', {
    provider: 'api',
    api: { baseUrl: trServer.baseUrl, model: 'whisper-1', apiKey: 'sk-test-transcribe' },
  }));

  const m = await createMeeting(f.admin, {
    title: '设备保障专题协调会',
    participantIds: [f.adminUser.id, f.members['李雷'].id, f.members['韩梅梅'].id],
  });
  await uploadAudio(f.admin, m.id, 'meeting.wav', toneWav(440, 1200));

  await drainWithClock(f, 8);

  const res = ok(await f.admin.get(`/api/meetings/${m.id}/minutes`));
  assert.ok(res.minutes, '自动生成应已产生 minutes 记录');
  assert.equal(res.minutes.status, 'ready', `状态异常：${res.minutes.status} ${res.minutes.errorMessage}`);
  assert.equal(res.minutes.provider, 'rule-engine');
  assert.equal(res.minutes.templateId, 'tpl-general', '无系列会议应回落到通用兜底模板');
  assert.equal(res.minutes.reviewStatus, 'draft');
  assert.equal(res.minutes.spec.metaGridEnabled, true);
  assert.ok(res.minutes.title.includes('设备保障专题协调会'));

  const doc = res.minutes.doc;
  assert.ok(doc && Array.isArray(doc.blocks));
  const lead = doc.blocks.find((b: any) => b.kind === 'lead');
  assert.ok(lead?.text.includes('召开设备保障专题协调会'));
  assert.ok(lead?.text.includes('三楼会议室'));
  const meta = doc.blocks.find((b: any) => b.kind === 'meta');
  assert.ok(meta.metaItems.some((it: any) => it.label === '会议地点' && it.value === '三楼会议室'));
  assert.ok(meta.metaItems.some((it: any) => it.label === '主 持 人' && it.value === '张敏'));

  const table = doc.blocks.find((b: any) => b.kind === 'table');
  assert.ok(table, '通用模板应自动附带议定事项责任分工表');
  assert.equal(table.rows.length, 2, `应恰好抽出 2 条议定事项，实际：${JSON.stringify(table.rows)}`);
  assert.equal(table.rows[0][2], '李雷');
  assert.equal(table.rows[1][2], '韩梅梅');
  assert.ok(table.rows[0][4].includes('备件核对表'));

  // 系统自动编号：h1 一、二、三…，item （一）（二）
  const decorated = res.minutes.decoratedBlocks;
  assert.ok(decorated.some((b: any) => b.kind === 'h1' && b.numLabel === '一、' && b.plainText === '一、会议概述'));
  assert.ok(decorated.some((b: any) => b.kind === 'item' && b.numLabel === '（一）'));

  // 输出前机器质检结果
  const q = res.minutes.quality;
  assert.ok(q && typeof q.checkedAt === 'string');
  assert.equal(q.aiReviewed, false, '离线规则引擎不做 AI 复核');
  assert.ok(Array.isArray(q.issues));

  // Export DOCX and parse it back with docparse
  const docxRes = await f.admin.get(`/api/meetings/${m.id}/minutes/export?format=docx`);
  assert.equal(docxRes.status, 200);
  assert.ok((docxRes.headers.get('content-type') || '').includes('wordprocessingml'));
  assert.equal(docxRes.buffer.subarray(0, 2).toString('utf8'), 'PK');
  const disposition = decodeURIComponent(docxRes.headers.get('content-disposition') || '');
  assert.ok(disposition.includes('（草稿）.docx'), `草稿导出文件名应带草稿标识：${disposition}`);
  const parsedDoc = extractDocxText(docxRes.buffer);
  assert.ok(parsedDoc.text.includes(doc.title));
  assert.ok(parsedDoc.text.includes('三楼会议室'));
  assert.ok(parsedDoc.text.includes('议定事项与责任分工'));
  assert.ok(parsedDoc.text.includes('备件核对表'));
  assert.ok(parsedDoc.text.includes('韩梅梅'));

  // 通用模板按 GB/T 9704-2012 调整：10.3 红色纪要标志（上边缘距版心上边缘 35mm）+ 7.3.3 第二层楷体不加粗
  assert.equal(res.minutes.spec.redheadEnabled, true);
  assert.equal(res.minutes.spec.redheadMetaMode, 'none');
  assert.equal(res.minutes.spec.itemTitleRole, 'kai');
  assert.ok(doc.redheadTitle && doc.redheadTitle.endsWith('纪要'));
  const docFiles = unzipSync(new Uint8Array(docxRes.buffer));
  const docXml = new TextDecoder('utf-8').decode(docFiles['word/document.xml']);
  const redPara = docXml.split('<w:p>').find((chunk) => chunk.includes('FF0000') && chunk.includes(doc.redheadTitle!)) || '';
  assert.ok(redPara, '导出的通用纪要 Word 应包含红色纪要标志段落');
  assert.match(redPara, /w:before="1984"/, '纪要标志上边缘距版心上边缘应为 35mm（1984 twips）');
  assert.match(redPara, /w:eastAsia="方正小标宋简体"/);
  assert.match(redPara, /w:jc w:val="center"/);
  const itemPara = docXml.split('<w:p>').find((chunk) => chunk.includes('楷体_GB2312')) || '';
  assert.ok(itemPara, '导出的通用纪要 Word 应包含楷体主题句（第二层）');
  assert.ok(!itemPara.includes('<w:b/>'), '国标第二层楷体主题句不应加粗');

  fs.writeFileSync(path.join(f.server.dataDir, 'sample-minutes.docx'), docxRes.buffer);

  const mdRes = await f.admin.get(`/api/meetings/${m.id}/minutes/export?format=md`);
  assert.equal(mdRes.status, 200);
  assert.ok(mdRes.text.includes('# ' + doc.title));
  assert.ok(mdRes.text.includes('| 序号 |'));
});

test('阶段5：国标通用模板生成、下载修改后上传、定稿确认与旧数据兼容', async (t) => {
  const f = await bootstrap();
  t.after(async () => { await f.server.close(); });

  const m = await createMeeting(f.admin, {
    title: '安全巡检专题会',
    participantIds: [f.adminUser.id, f.members['韩梅梅'].id, f.members['王五'].id],
  });
  await uploadMinutes(
    f.admin,
    m.id,
    'minutes.txt',
    '请韩梅梅负责整理安全巡检照片，明天之前提交。\n验收标准：巡检照片、整改记录单\n本周不采购办公用品。',
  );

  // 旧版模板文本解析接口保持可用
  const tplDocx = buildDocx([
    { type: 'title', text: '{{title}}' },
    { type: 'paragraph', text: '会议时间：{{meetingTime}}' },
    { type: 'paragraph', text: '参会人员：{{attendees}}' },
    { type: 'heading', text: '一、会议基本情况' },
    { type: 'paragraph', text: '{{overview}}' },
    { type: 'paragraph', text: '{{decisionsTable}}' },
  ]);
  const parsedTpl = ok(await f.admin.postForm('/api/minutes/template/parse', fileForm('file', 'template.docx', tplDocx)));
  assert.ok(parsedTpl.templateText.includes('{{decisionsTable}}'));

  // 轻量版只允许国标通用模板：自定义模板创建与非通用模板生成均拒绝
  expectStatus(await f.members['李雷'].client.post('/api/minutes-templates', { name: '自定义模板' }), 403);
  expectStatus(await f.members['李雷'].client.post('/api/series', { name: '成员自建系列' }), 403);
  expectStatus(await f.members['李雷'].client.put('/api/minutes-templates/tpl-general', { promptText: '越权修改' }), 403);
  expectStatus(await f.admin.post(`/api/meetings/${m.id}/minutes/generate`, { templateId: 'tpl-not-exist', engine: 'rule' }), 400);

  // 指定通用模板生成（离线规则引擎）
  const gen = await f.admin.post(`/api/meetings/${m.id}/minutes/generate`, { templateId: 'tpl-general', engine: 'rule' });
  assert.equal(gen.status, 202);
  await drainWithClock(f, 3);
  const v = ok(await f.admin.get(`/api/meetings/${m.id}/minutes`));
  assert.equal(v.minutes.status, 'ready', v.minutes.errorMessage);
  assert.equal(v.minutes.templateId, 'tpl-general');
  assert.equal(v.minutes.spec.redheadEnabled, true);
  const items = v.minutes.decoratedBlocks.filter((b: any) => b.kind === 'item');
  assert.ok(items.length >= 1);

  const docxBefore = decodeURIComponent((await f.admin.get(`/api/meetings/${m.id}/minutes/export?format=docx`)).headers.get('content-disposition') || '');
  assert.ok(docxBefore.includes('（草稿）.docx'));

  // 旧在线编辑接口已移除
  expectStatus(await f.admin.put(`/api/meetings/${m.id}/minutes`, { doc: { title: 'x', blocks: [] } }), 404);

  // 损坏文件 / 不支持的扩展名拒绝上传
  expectStatus(await f.admin.postForm(`/api/meetings/${m.id}/minutes/upload`, fileForm('file', 'bad.docx', Buffer.from('not a zip'))), 400);
  expectStatus(await f.admin.postForm(`/api/meetings/${m.id}/minutes/upload`, fileForm('file', 'bad.pdf', Buffer.from('%PDF-1.4 fake'))), 400);

  // 本地下载后修改再上传：Word 原样保存，预览保留本地手写编号，不重复编号也不剥离
  const revisedBuf = buildDocx([
    { type: 'title', text: '安全巡检专题会会议纪要' },
    { type: 'heading', text: '一、会议概述' },
    { type: 'paragraph', text: '会议听取了安全巡检准备情况汇报，明确下步任务。' },
    { type: 'paragraph', text: '（一）请韩梅梅负责整理安全巡检照片，明天之前提交。' },
  ], { title: '安全巡检专题会会议纪要' });
  const uploaded = ok(await f.admin.postForm(
    `/api/meetings/${m.id}/minutes/upload`,
    fileForm('file', '安全巡检修改稿.docx', revisedBuf, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
  ));
  assert.equal(uploaded.minutes.edited, true);
  assert.equal(uploaded.minutes.reviewStatus, 'draft');
  assert.equal(uploaded.minutes.uploadedRevision.filename, '安全巡检修改稿.docx');
  assert.ok(uploaded.minutes.doc.title.includes('安全巡检专题会'));
  assert.ok(uploaded.minutes.doc.blocks.some((b: any) => b.text === '一、会议概述'), '上传稿本地编号原样保留');
  assert.ok(uploaded.minutes.doc.blocks.some((b: any) => b.text === '（一）请韩梅梅负责整理安全巡检照片，明天之前提交。'));
  assert.equal(uploaded.minutes.quality.manualEdited, true);

  const draftDocx = await f.admin.get(`/api/meetings/${m.id}/minutes/export?format=docx`);
  const dispDraft = decodeURIComponent(draftDocx.headers.get('content-disposition') || '');
  assert.ok(dispDraft.includes('（草稿）.docx'), `草稿导出文件名应带草稿标识：${dispDraft}`);
  assert.ok(Buffer.compare(Buffer.from(draftDocx.buffer), revisedBuf) === 0, '上传修改稿后下载 Word 必须原样返回上传文件字节');
  const draftMd = await f.admin.get(`/api/meetings/${m.id}/minutes/export?format=md`);
  assert.ok(draftMd.text.includes('（一）请韩梅梅负责整理安全巡检照片'));

  // 确认定稿：导出文件名去掉草稿标识，内容仍为上传的 Word 原件
  const confirmed = ok(await f.admin.post(`/api/meetings/${m.id}/minutes/confirm`, {}));
  assert.equal(confirmed.minutes.reviewStatus, 'confirmed');
  const docxFinal = await f.admin.get(`/api/meetings/${m.id}/minutes/export?format=docx`);
  const dispFinal = decodeURIComponent(docxFinal.headers.get('content-disposition') || '');
  assert.ok(!dispFinal.includes('草稿'), `定稿导出文件名不应带草稿标识：${dispFinal}`);
  assert.ok(dispFinal.includes('安全巡检专题会') && dispFinal.endsWith('.docx'));
  assert.ok(Buffer.compare(Buffer.from(docxFinal.buffer), revisedBuf) === 0, '定稿后下载 Word 仍为上传的修改稿原件');

  // 重新打开修改
  const reopened = ok(await f.admin.post(`/api/meetings/${m.id}/minutes/reopen`, {}));
  assert.equal(reopened.minutes.reviewStatus, 'draft');

  // 兼容 .txt 上传（自动封装为可下载的 docx）与重新生成时清空已上传修改稿
  const txtUp = ok(await f.admin.postForm(
    `/api/meetings/${m.id}/minutes/upload`,
    fileForm('file', '修改稿文本.txt', '安全巡检专题会会议纪要\n一、会议补充说明\n韩梅梅于3月12日前补充提交夜班巡检记录。'),
  ));
  assert.equal(txtUp.minutes.reviewStatus, 'draft');
  assert.ok(extractDocxText((await f.admin.get(`/api/meetings/${m.id}/minutes/export?format=docx`)).buffer).text.includes('夜班巡检记录'));

  ok(await f.admin.post(`/api/meetings/${m.id}/minutes/generate`, { templateId: 'tpl-general', engine: 'rule' }));
  await drainWithClock(f, 3);
  const regen = ok(await f.admin.get(`/api/meetings/${m.id}/minutes`));
  assert.equal(regen.minutes.status, 'ready', regen.minutes.errorMessage);
  assert.equal(regen.minutes.uploadedRevision, null, '重新生成后应清空上传修改稿');
  assert.equal(regen.minutes.edited, false);
  const regenDocx = await f.admin.get(`/api/meetings/${m.id}/minutes/export?format=docx`);
  assert.ok(!extractDocxText(regenDocx.buffer).text.includes('夜班巡检记录'), '重新生成后导出内容不应残留上传稿');

  // 旧版 v3 content_json 数据兼容（直接写入旧结构）
  const m2 = await createMeeting(f.admin, { title: '历史数据兼容测试会', participantIds: [f.adminUser.id] });
  const now = new Date(f.clock.current.getTime()).toISOString();
  const legacyContent = {
    title: '历史数据兼容测试会会议纪要',
    meetingTime: '2026年3月10日 10:00',
    location: '二楼会议室',
    host: '张敏',
    attendees: '张敏、韩梅梅',
    recorder: '张敏',
    overview: '会议回顾了历史版本纪要数据兼容性。',
    topics: [{ heading: '兼容性验证', summary: '旧版议题应能正常查看与导出。', keyPoints: ['要点一'], segmentSeqs: [] }],
    decisions: [{ seq: 1, title: '补充测试用例', requirement: '覆盖旧数据', ownerName: '韩梅梅', dueDate: '2026-03-12', acceptanceCriteria: ['用例通过'], segmentSeqs: [] }],
    otherNotes: [],
  };
  f.server.app.core.db.run(
    `INSERT INTO meeting_minutes(meeting_id, request_id, status, title, content_json, markdown, template_text, provider, model_version, created_at, updated_at)
     VALUES(?, '', 'ready', ?, ?, '', '', 'rule-engine', 'rule-v3', ?, ?)`,
    m2.id, legacyContent.title, JSON.stringify(legacyContent), now, now,
  );
  const legacyView = ok(await f.admin.get(`/api/meetings/${m2.id}/minutes`));
  assert.ok(legacyView.minutes.doc.blocks.some((b: any) => b.kind === 'meta'));
  assert.ok(legacyView.minutes.doc.blocks.some((b: any) => b.kind === 'table'));
  assert.ok(legacyView.minutes.doc.blocks.some((b: any) => b.kind === 'item' && b.heading === '兼容性验证。'));
  const legacyDocx = await f.admin.get(`/api/meetings/${m2.id}/minutes/export?format=docx`);
  assert.equal(legacyDocx.status, 200);
  assert.ok(extractDocxText(legacyDocx.buffer).text.includes('兼容性验证'));
});

test('阶段5：权限隔离、OpenAI 模型生成与自动复核、系统提示词设置、关闭自动生成与级联删除', async (t) => {
  const f = await bootstrap();
  t.after(async () => { await f.server.close(); });

  const m = await createMeeting(f.admin, {
    title: '季度经营分析会',
    participantIds: [f.adminUser.id, f.members['李雷'].id],
  });
  await uploadMinutes(f.admin, m.id, 'q.txt', '请李雷负责更新季度销售数据表，明天之前提交。\n验收标准：销售数据表\n办公用品采购本周暂不安排，不需要单独购买。');

  // Participant can read/export once ready, non-participant cannot read
  await drainWithClock(f, 3); // text upload alone does NOT auto-generate minutes (only audio triggers auto)
  const beforeManual = ok(await f.admin.get(`/api/meetings/${m.id}/minutes`));
  assert.equal(beforeManual.minutes, null, '仅上传文字材料不触发自动生成，需手动生成');
  assert.ok(beforeManual.availableTemplates.length >= 1);

  ok(await f.admin.post(`/api/meetings/${m.id}/minutes/generate`, {}));
  await drainWithClock(f, 3);
  assert.equal(ok(await f.members['李雷'].client.get(`/api/meetings/${m.id}/minutes`)).minutes.status, 'ready');
  assert.equal((await f.members['李雷'].client.get(`/api/meetings/${m.id}/minutes/export?format=docx`)).status, 200);

  expectStatus(await f.members['王五'].client.get(`/api/meetings/${m.id}/minutes`), 403);
  expectStatus(await f.members['李雷'].client.post(`/api/meetings/${m.id}/minutes/generate`, {}), 403);
  expectStatus(await f.members['李雷'].client.put(`/api/meetings/${m.id}/minutes`, { doc: { title: 'x', blocks: [] } }), 404);
  expectStatus(
    await f.members['李雷'].client.postForm(
      `/api/meetings/${m.id}/minutes/upload`,
      fileForm('file', 'x.docx', buildDocx([{ type: 'paragraph', text: '参会人尝试越权上传修改稿正文内容' }])), 
    ),
    403,
  );
  expectStatus(await f.members['李雷'].client.post(`/api/meetings/${m.id}/minutes/confirm`, {}), 403);
  expectStatus(await f.members['李雷'].client.put('/api/admin/settings/minutes', { autoGenerate: false }), 403);

  // 全局系统提示词可编辑与恢复默认
  const updatedPrompt = ok(await f.admin.put('/api/admin/settings/minutes', { systemPrompt: '自定义系统提示词：请使用简洁公文语体。' }));
  assert.equal(updatedPrompt.settings.minutes.systemPrompt, '自定义系统提示词：请使用简洁公文语体。');
  const resetPrompt = ok(await f.admin.put('/api/admin/settings/minutes', { resetSystemPrompt: true }));
  assert.ok(resetPrompt.settings.minutes.systemPrompt.length > 20);
  assert.notEqual(resetPrompt.settings.minutes.systemPrompt, '自定义系统提示词：请使用简洁公文语体。');

  // OpenAI-compatible provider: 生成初稿 + 自动复核修订；幻觉 refs 被过滤
  const mock = await startOpenAIMock((body) => {
    const input = parseOpenAIUserInput(body);
    if (input && (Array.isArray(input.reviewSteps) || (Array.isArray(input.segments) && typeof input.meetingTitle === 'string'))) {
      if (Array.isArray(input.reviewSteps)) {
        return {
          content: JSON.stringify({
            reviewNotes: '已核对责任部门与否定语义，修订 1 处表述',
            blocks: [
              { kind: 'lead', text: '会议分析了季度经营数据，并明确后续数据报送要求。纪要如下：' },
              { kind: 'h1', text: '销售数据管理' },
              { kind: 'item', heading: '数据报送', text: '李雷牵头，更新季度销售数据表，明天之前提交。', refs: [1, 999] },
              { kind: 'paragraph', text: '办公用品采购本周暂不安排，不需要单独购买。' },
            ],
          }),
        };
      }
      return {
        content: JSON.stringify({
          title: '季度经营分析会会议纪要',
          blocks: [
            { kind: 'lead', text: '会议分析了季度经营数据。纪要如下：' },
            { kind: 'h1', text: '销售数据管理' },
            { kind: 'item', heading: '数据报送', text: '李雷牵头，更新季度销售数据表，明天之前提交。', refs: [1, 999] },
          ],
        }),
      };
    }
    return { status: 500, content: 'unexpected payload' };
  });
  t.after(async () => { await mock.close(); });
  ok(await f.admin.put('/api/admin/settings/text-provider', {
    mode: 'openai',
    baseUrl: mock.baseUrl,
    model: 'test-minutes-model',
    apiKey: 'sk-mock-key',
  }));
  ok(await f.admin.post(`/api/meetings/${m.id}/minutes/generate`, {}));
  await drainWithClock(f, 4);
  const aiView = ok(await f.admin.get(`/api/meetings/${m.id}/minutes`)).minutes;
  assert.equal(aiView.status, 'ready', aiView.errorMessage);
  assert.equal(aiView.doc.title, '季度经营分析会会议纪要');
  assert.equal(aiView.quality.aiReviewed, true, '开启大模型且配置 aiReviewEnabled 时应自动做一轮 AI 复核');
  assert.ok(aiView.quality.aiReviewSummary.includes('已核对'));
  const aiItem = aiView.doc.blocks.find((b: any) => b.kind === 'item');
  assert.deepEqual(aiItem.refs, [1], '不存在的片段序号必须被服务端过滤');
  assert.ok(aiView.decoratedBlocks.find((b: any) => b.id === aiItem.id).sources.length === 1);
  const aiTable = aiView.doc.blocks.find((b: any) => b.kind === 'table');
  assert.equal(aiTable.rows[0][2], '李雷', '分工表责任人必须来自服务端候选数据');
  assert.ok(aiView.providerText.includes('test-minutes-model'));
  // 复核后包含对“暂不安排采购”否定语义的段落
  assert.ok(aiView.doc.blocks.some((b: any) => b.kind === 'paragraph' && b.text.includes('暂不安排')));

  // 关闭 AI 复核后不再发起第二次调用
  ok(await f.admin.put('/api/admin/settings/minutes', { aiReviewEnabled: false }));
  const beforeCalls = mock.requests.length;
  ok(await f.admin.post(`/api/meetings/${m.id}/minutes/generate`, {}));
  await drainWithClock(f, 4);
  assert.equal(mock.requests.length - beforeCalls, 1, '关闭 AI 复核后只应发起 1 次生成调用');
  const noReview = ok(await f.admin.get(`/api/meetings/${m.id}/minutes`)).minutes;
  assert.equal(noReview.quality.aiReviewed, false);
  ok(await f.admin.put('/api/admin/settings/minutes', { aiReviewEnabled: true }));

  // Switch text provider back to mock, disable autoGenerate
  ok(await f.admin.put('/api/admin/settings/text-provider', { mode: 'mock' }));
  ok(await f.admin.put('/api/admin/settings/minutes', { autoGenerate: false }));
  const m2 = await createMeeting(f.admin, { title: '不自动生成测试会', participantIds: [f.adminUser.id] });
  // Inject minimal segment via direct DB insert to simulate ready transcription without external provider
  const now = new Date(f.clock.current.getTime()).toISOString();
  f.server.app.core.db.run(
    "INSERT INTO materials(id, meeting_id, kind, original_filename, stored_path, mime_type, size_bytes, uploader_id, status, created_at, updated_at) VALUES('mat_test_noauto', ?, 'text', 't.txt', '/tmp/none', 'text/plain', 10, ?, 'ready', ?, ?)",
    m2.id, f.adminUser.id, now, now,
  );
  f.server.app.core.db.run(
    "INSERT INTO transcript_segments(id, material_id, meeting_id, seq, speaker_key, speaker_label, text, created_at, updated_at) VALUES('seg_noauto_1', 'mat_test_noauto', ?, 1, 'S1', '发言人1', '请李雷负责测试任务，明天之前完成。', ?, ?)",
    m2.id, now, now,
  );
  // Call enqueue with trigger auto directly to confirm settings gate
  assert.throws(() => f.server.app.core.minutes.enqueue(null, m2.id, { trigger: 'auto' }));
  assert.equal(ok(await f.admin.get(`/api/meetings/${m2.id}/minutes`)).minutes, null);

  // Meeting delete cascades meeting_minutes
  const del = await f.admin.del(`/api/meetings/${m.id}`);
  ok(del);
  assert.equal(f.server.app.core.db.get('SELECT COUNT(*) AS c FROM meeting_minutes WHERE meeting_id = ?', m.id)?.c, 0);
});
