import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  bootstrap,
  createMeeting,
  expectStatus,
  ok,
  removeDir,
  toneWav,
  twoSpeakerWav,
  mixedWav,
  uploadAudio,
  uploadVoiceSample,
  fileForm,
} from './helpers.ts';

interface TrSeg {
  startMs: number;
  endMs: number;
  text: string;
}

function startTranscriptionMock(initial: TrSeg[] = [{ startMs: 0, endMs: 3300, text: '大家好，今天讨论交付安排。' }]) {
  let status = 200;
  let segments = initial;
  let calls = 0;
  let failMode: 'status' | 'network-close' = 'status';
  const auths: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      calls += 1;
      auths.push(String(req.headers.authorization ?? ''));
      if (status >= 400) {
        if (failMode === 'network-close') {
          req.socket.destroy();
          return;
        }
        res.statusCode = status;
        res.setHeader('Content-Type', 'text/plain');
        res.end(`mock transcription failure ${status}`);
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        segments: segments.map((s) => ({ start: s.startMs / 1000, end: s.endMs / 1000, text: s.text })),
      }));
    });
  });
  return {
    url: '',
    auths,
    get calls() { return calls; },
    resetCalls() { calls = 0; },
    setStatus(s: number, mode: 'status' | 'network-close' = 'status') { status = s; failMode = mode; },
    setSegments(segs: TrSeg[]) { segments = segs; },
    async start() {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address() as AddressInfo;
      this.url = `http://127.0.0.1:${addr.port}/v1`;
      return this;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('阶段2：本地占位转写离线可用；本地/API 失败保留状态且重试不切换提供方', async () => {
  const mock = await startTranscriptionMock().start();
  const fx = await bootstrap({ overrides: { transcribeMaxAttempts: 2, extractMaxAttempts: 1 } });
  try {
    const meeting = await createMeeting(fx.admin, { title: '转写引擎测试会议' });

    // 默认本地占位引擎：离线完成分段与说话人区分，不识别文字
    const mat1 = await uploadAudio(fx.admin, meeting.id, '周会录音.wav', toneWav(440, 4000));
    assert.equal(mat1.provider, 'local');
    assert.equal(mat1.status, 'pending');
    await fx.server.drain();
    let detail = ok(await fx.admin.get(`/api/meetings/${meeting.id}`));
    const m1 = detail.materials.find((x: any) => x.id === mat1.id);
    assert.equal(m1.status, 'ready');
    assert.equal(m1.engine, 'placeholder-local');
    assert.equal(m1.provider, 'local');
    assert.equal(m1.progress, 100);
    const segs1 = detail.segments.filter((s: any) => s.materialId === mat1.id);
    assert.ok(segs1.length >= 1);
    assert.match(segs1[0].text, /占位转写/);

    // 本地 whisper.cpp 缺失：失败保留，不静默切换到可用的独立 API
    ok(await fx.admin.put('/api/admin/settings/transcription', {
      provider: 'local',
      local: { engine: 'whisper_cpp', whisperBin: '/nonexistent/whisper-cli', whisperModelPath: '/nonexistent/model.bin' },
      api: { baseUrl: mock.url, model: 'whisper-1', apiKey: 'tr-key' },
    }));
    const callsBefore = mock.calls;
    const mat2 = await uploadAudio(fx.admin, meeting.id, '本地失败.wav', toneWav(440, 3000));
    await fx.server.drain();
    detail = ok(await fx.admin.get(`/api/meetings/${meeting.id}`));
    let m2 = detail.materials.find((x: any) => x.id === mat2.id);
    assert.equal(m2.status, 'failed');
    assert.equal(m2.provider, 'local');
    assert.match(String(m2.errorMessage), /whisper|未找到/);
    assert.equal(mock.calls, callsBefore, '本地引擎失败不得自动切换到独立 API');
    // 重试仍使用本地提供方
    expectStatus(await fx.admin.post(`/api/materials/${mat2.id}/retry-transcription`, {}), 200);
    await fx.server.drain();
    detail = ok(await fx.admin.get(`/api/meetings/${meeting.id}`));
    m2 = detail.materials.find((x: any) => x.id === mat2.id);
    assert.equal(m2.status, 'failed');
    assert.equal(m2.provider, 'local');
    assert.equal(mock.calls, callsBefore);

    // 独立 API 模式：任务创建时固定 provider，之后改设置也不会切换
    ok(await fx.admin.put('/api/admin/settings/transcription', {
      provider: 'api',
      api: { baseUrl: mock.url, model: 'whisper-1', apiKey: 'tr-key' },
    }));
    const settings = ok(await fx.admin.get('/api/admin/settings')).settings;
    assert.equal(settings.transcription.provider, 'api');
    assert.equal(settings.transcription.api.apiKeyConfigured, true);
    assert.equal(JSON.stringify(settings).includes('tr-key'), false, '接口不得回显转写 API 密钥');

    const tested = ok(await fx.admin.post('/api/admin/settings/test', { target: 'transcription' }));
    assert.equal(tested.ok, true, `转写 API 连接测试应成功：${tested.message}`);
    assert.ok(mock.auths.includes('Bearer tr-key'));

    const mat3 = await uploadAudio(fx.admin, meeting.id, 'API转写.wav', toneWav(520, 3300));
    assert.equal(mat3.provider, 'api');
    // 创建任务后立刻切回本地占位引擎，已入队任务仍按 api 执行
    ok(await fx.admin.put('/api/admin/settings/transcription', { provider: 'local', local: { engine: 'placeholder' } }));
    await fx.server.drain();
    detail = ok(await fx.admin.get(`/api/meetings/${meeting.id}`));
    const m3 = detail.materials.find((x: any) => x.id === mat3.id);
    assert.equal(m3.status, 'ready');
    assert.equal(m3.provider, 'api');
    assert.equal(m3.engine, 'external-transcription-api');
    const segs3 = detail.segments.filter((s: any) => s.materialId === mat3.id);
    assert.equal(segs3.length, 1);
    assert.equal(segs3[0].text, '大家好，今天讨论交付安排。');

    // 独立 API 失败：不切换本地，重试仍为 api；恢复后重试成功
    ok(await fx.admin.put('/api/admin/settings/transcription', {
      provider: 'api',
      api: { baseUrl: mock.url, model: 'whisper-1', apiKey: 'tr-key' },
    }));
    mock.setStatus(500);
    mock.resetCalls();
    const mat4 = await uploadAudio(fx.admin, meeting.id, 'API失败.wav', toneWav(660, 3000));
    await fx.server.drain();
    detail = ok(await fx.admin.get(`/api/meetings/${meeting.id}`));
    let m4 = detail.materials.find((x: any) => x.id === mat4.id);
    assert.equal(m4.status, 'failed');
    assert.equal(m4.provider, 'api');
    assert.match(String(m4.errorMessage), /服务异常|500/);
    assert.equal(mock.calls, 2, '失败重试次数受 transcribeMaxAttempts 限制');
    mock.setStatus(200);
    expectStatus(await fx.admin.post(`/api/materials/${mat4.id}/retry-transcription`, {}), 200);
    await fx.server.drain();
    detail = ok(await fx.admin.get(`/api/meetings/${meeting.id}`));
    m4 = detail.materials.find((x: any) => x.id === mat4.id);
    assert.equal(m4.status, 'ready');
    assert.equal(m4.provider, 'api');
    assert.equal(mock.calls, 3);
  } finally {
    await mock.close();
    await fx.server.close();
    removeDir(fx.dataDir);
  }
});

test('阶段2：声纹同意与三种登记、录音清理、会议匹配、未知不强套、撤销停止匹配、改名仅本次会议', async () => {
  const mock = await startTranscriptionMock([
    { startMs: 0, endMs: 4000, text: '需要尽快整理报价单并发送给客户。' },
    { startMs: 4700, endMs: 8700, text: '今天天气不错，大家休息一下。' },
  ]).start();
  const fx = await bootstrap({ overrides: { extractMaxAttempts: 1 } });
  try {
    const lilei = fx.members['李雷'];
    const han = fx.members['韩梅梅'];
    const wang = fx.members['王五'];
    ok(await fx.admin.put('/api/admin/settings/transcription', {
      provider: 'api',
      api: { baseUrl: mock.url, model: 'whisper-1', apiKey: 'tr-key' },
    }));
    const meeting = await createMeeting(fx.admin, {
      title: '声纹与转写校对会议',
      participantIds: [lilei.id, han.id],
    });
    const mat = await uploadAudio(fx.admin, meeting.id, '双人会议.wav', twoSpeakerWav(440, 880, 4000));
    await fx.server.drain();
    let detail = ok(await fx.admin.get(`/api/meetings/${meeting.id}`));
    const matView = detail.materials.find((x: any) => x.id === mat.id);
    assert.equal(matView.status, 'ready');
    let segs = detail.segments.filter((s: any) => s.materialId === mat.id);
    assert.equal(segs.length, 2, '占位声纹引擎应区分两名说话人');
    assert.notEqual(segs[0].speakerKey, segs[1].speakerKey);
    assert.equal(segs[0].matchStatus, 'unmatched');
    assert.equal(segs[0].assignedUserId, null);
    assert.equal(segs[1].matchStatus, 'unmatched');
    const segA = segs[0];
    const segB = segs[1];
    let drafts = detail.candidates.filter((c: any) => c.status === 'draft');
    assert.equal(drafts.length, 1);
    const draft = drafts[0];
    assert.equal(draft.ownerUserId, null, '原文未提名负责人时不推断');
    assert.match(String(draft.requirement), /整理报价单/);

    // 组织者把发言人 A 标注为李雷：只重查草稿候选，不自动建立声纹档案
    const renamed = ok(await fx.admin.post(`/api/segments/${segA.id}/rename`, { userId: lilei.id }));
    assert.equal(renamed.segment.displayName, '李雷');
    assert.equal(renamed.affectedCandidates.length, 1);
    assert.equal(renamed.affectedCandidates[0].ownerUserId, lilei.id);
    assert.match(renamed.affectedCandidates[0].ownerWarning, /核对后确认/);
    detail = ok(await fx.admin.get(`/api/meetings/${meeting.id}`));
    const draftAfter = detail.candidates.find((c: any) => c.id === draft.id);
    assert.equal(draftAfter.ownerUserId, lilei.id);
    assert.ok(draftAfter.ownerWarning);
    let vp = ok(await lilei.client.get('/api/me/voiceprint'));
    assert.equal(vp.consent, null);
    assert.equal(vp.activeTemplate, null, '姓名标注不会自动建档');
    assert.equal(vp.engine.name, 'placeholder-dsp');
    assert.ok(vp.policy.purpose && vp.policy.storage && vp.policy.deletion && vp.policy.consent);
    assert.ok(vp.eligibleHistorySegments.some((s: any) => s.segmentId === segA.id), '归属本人的单人片段可用于历史登记');

    // 发布更正后的候选；之后改名不得自动改派已发布事项
    const itemId = ok(await fx.admin.post(`/api/candidates/${draft.id}/publish`, {})).itemId;
    const renameAgain = ok(await fx.admin.post(`/api/segments/${segA.id}/rename`, { userId: wang.id }));
    assert.equal(renameAgain.affectedCandidates.length, 0, '已发布候选不再自动改派');
    const itemAfter = ok(await fx.admin.get(`/api/items/${itemId}`));
    assert.equal(itemAfter.item.ownerId, lilei.id);
    assert.equal(itemAfter.item.ownerName, '李雷');
    const wangVp = ok(await wang.client.get('/api/me/voiceprint'));
    assert.equal(wangVp.activeTemplate, null, '改名不能替他人自动建档');
    // 恢复为李雷以便历史片段登记（历史片段要求归属本人）
    ok(await fx.admin.post(`/api/segments/${segA.id}/rename`, { userId: lilei.id }));

    // ---- 李雷：必须先同意；麦克风 3 段登记 ----
    const noConsent = expectStatus(await lilei.client.post('/api/me/voiceprint/enrollments', { mode: 'mic', consent: false }), 400);
    assert.equal(noConsent.error.code, 'consent_required');
    vp = ok(await lilei.client.get('/api/me/voiceprint'));
    assert.equal(vp.consent, null);
    const micEnr = ok(await lilei.client.post('/api/me/voiceprint/enrollments', { mode: 'mic', consent: true })).enrollment;
    assert.equal(micEnr.mode, 'mic');
    assert.equal(micEnr.status, 'draft');
    // 未满 3 段不能提交
    await uploadVoiceSample(lilei.client, micEnr.id, 'mic1.wav', toneWav(440, 7000));
    await uploadVoiceSample(lilei.client, micEnr.id, 'mic2.wav', toneWav(440, 7000));
    expectStatus(await lilei.client.post(`/api/me/voiceprint/enrollments/${micEnr.id}/submit`, {}), 400);
    await uploadVoiceSample(lilei.client, micEnr.id, 'mic3.wav', toneWav(440, 7000));
    // 第 4 段被拒绝（最多 3 段）
    expectStatus(
      await lilei.client.postForm(`/api/me/voiceprint/enrollments/${micEnr.id}/samples`, fileForm('file', 'mic4.wav', toneWav(440, 7000), 'audio/wav')),
      400,
    );
    const micResult = ok(await lilei.client.post(`/api/me/voiceprint/enrollments/${micEnr.id}/submit`, {}));
    assert.equal(micResult.status, 'completed');
    assert.ok(micResult.checks.length === 3 && micResult.checks.every((c: any) => c.ok));
    assert.equal(micResult.template.source, 'mic');
    assert.equal(micResult.enrollment.status, 'completed');
    // 登记专用录音处理后删除
    const voiceDir = path.join(fx.dataDir, 'uploads', 'voice', micEnr.id);
    assert.equal(fs.existsSync(voiceDir), false, '声纹登记录音应在处理后删除');
    vp = ok(await lilei.client.get('/api/me/voiceprint'));
    assert.ok(vp.activeTemplate);
    assert.equal(vp.activeTemplate.source, 'mic');
    assert.equal(vp.activeTemplate.engine, 'placeholder-dsp');

    // ---- 李雷：历史单人片段登记 ----
    const histEnr = ok(await lilei.client.post('/api/me/voiceprint/enrollments', { mode: 'history', consent: true })).enrollment;
    // 历史模式不能用上传样本接口
    expectStatus(
      await lilei.client.postForm(`/api/me/voiceprint/enrollments/${histEnr.id}/samples`, fileForm('file', 'a.wav', toneWav(440, 4000), 'audio/wav')),
      400,
    );
    ok(await lilei.client.post(`/api/me/voiceprint/enrollments/${histEnr.id}/history`, { segmentId: segA.id }));
    const histResult = ok(await lilei.client.post(`/api/me/voiceprint/enrollments/${histEnr.id}/submit`, {}));
    assert.equal(histResult.status, 'completed');
    assert.equal(histResult.template.source, 'history');
    assert.equal(fs.existsSync(path.join(fx.dataDir, 'uploads', 'voice', histEnr.id)), false);

    // ---- 韩梅梅：上传单人录音登记；过短录音拒绝；拒绝不产生模板 ----
    expectStatus(await han.client.post('/api/me/voiceprint/enrollments', { mode: 'upload', consent: false }), 400);
    const badEnr = ok(await han.client.post('/api/me/voiceprint/enrollments', { mode: 'upload', consent: true })).enrollment;
    await uploadVoiceSample(han.client, badEnr.id, '太短.wav', toneWav(880, 1000));
    const rejected = ok(await han.client.post(`/api/me/voiceprint/enrollments/${badEnr.id}/submit`, {}));
    assert.equal(rejected.status, 'rejected');
    assert.match(rejected.rejectReason, /过短/);
    assert.equal(ok(await han.client.get('/api/me/voiceprint')).activeTemplate, null);
    assert.equal(fs.existsSync(path.join(fx.dataDir, 'uploads', 'voice', badEnr.id)), false, '拒绝后的录音也应删除');

    const upEnr = ok(await han.client.post('/api/me/voiceprint/enrollments', { mode: 'upload', consent: true })).enrollment;
    await uploadVoiceSample(han.client, upEnr.id, '韩梅梅.wav', toneWav(880, 4000));
    const upResult = ok(await han.client.post(`/api/me/voiceprint/enrollments/${upEnr.id}/submit`, {}));
    assert.equal(upResult.status, 'completed');
    assert.equal(upResult.template.source, 'upload');

    // 重叠/混说录音不能用于登记
    const overlapEnr = ok(await wang.client.post('/api/me/voiceprint/enrollments', { mode: 'upload', consent: true })).enrollment;
    await uploadVoiceSample(wang.client, overlapEnr.id, '混说.wav', mixedWav(440, 880, 4000));
    const overlapRes = ok(await wang.client.post(`/api/me/voiceprint/enrollments/${overlapEnr.id}/submit`, {}));
    assert.equal(overlapRes.status, 'rejected');
    assert.match(overlapRes.rejectReason, /重叠|混说|单人/);
    assert.equal(ok(await wang.client.get('/api/me/voiceprint')).activeTemplate, null);

    // ---- 会议匹配：已登记参会人自动匹配；未知人保持未匹配，不强行套用姓名 ----
    mock.setSegments([
      { startMs: 0, endMs: 4000, text: '需要尽快整理报价单并发送给客户。' },
      { startMs: 4700, endMs: 8700, text: '今天天气不错，大家休息一下。' },
    ]);
    const m2 = await createMeeting(fx.admin, { title: '声纹匹配会议', participantIds: [lilei.id, wang.id] });
    const mat2 = await uploadAudio(fx.admin, m2.id, '440与1320.wav', twoSpeakerWav(440, 1320, 4000));
    await fx.server.drain();
    const d2 = ok(await fx.admin.get(`/api/meetings/${m2.id}`));
    const segs2 = d2.segments.filter((s: any) => s.materialId === mat2.id);
    assert.equal(segs2.length, 2);
    const matchedSeg = segs2.find((s: any) => s.startMs < 1000);
    const unknownSeg = segs2.find((s: any) => s.startMs > 4000);
    assert.ok(matchedSeg && unknownSeg);
    assert.equal(matchedSeg.matchStatus, 'matched');
    assert.equal(matchedSeg.assignedUserId, lilei.id);
    assert.equal(matchedSeg.displayName, '李雷');
    assert.ok(matchedSeg.matchConfidence >= 0.82);
    assert.notEqual(unknownSeg.matchStatus, 'matched');
    assert.equal(unknownSeg.assignedUserId, null, '未知说话人不得被强行分配');
    assert.equal(unknownSeg.displayName, null);

    // 批量改名（仅本次会议）：只更新指定会议片段；M2 保持不受影响
    const batch = ok(await fx.admin.post(`/api/meetings/${m2.id}/segments/batch-rename`, {
      speakerKey: unknownSeg.speakerKey,
      materialId: mat2.id,
      displayName: '外部嘉宾',
    }));
    assert.equal(batch.updated, 1);
    const d2After = ok(await fx.admin.get(`/api/meetings/${m2.id}`));
    const unknownAfter = d2After.segments.find((s: any) => s.id === unknownSeg.id);
    assert.equal(unknownAfter.displayName, '外部嘉宾');
    assert.equal(unknownAfter.matchStatus, 'manual');
    assert.equal(unknownAfter.assignedUserId, null);
    const m1Still = ok(await fx.admin.get(`/api/meetings/${meeting.id}`));
    assert.ok(m1Still.segments.some((s: any) => s.id === segB.id && s.displayName === null), '改名仅作用于本次会议');

    // 拆分片段
    const split = ok(await fx.admin.post(`/api/segments/${matchedSeg.id}/split`, { ratio: 0.5, textOffset: 6 }));
    assert.equal(split.original.text.length + split.created.text.length, matchedSeg.text.length);
    assert.ok(split.created.id !== split.original.id);

    // ---- 撤销声纹后停止匹配并清除特征 ----
    const revoked = ok(await lilei.client.post('/api/me/voiceprint/revoke', {}));
    assert.equal(revoked.revoked, 1);
    vp = ok(await lilei.client.get('/api/me/voiceprint'));
    assert.equal(vp.activeTemplate, null);
    const tplRow = fx.server.app.core.db.get<{ status: string; feature_dim: number; feature_enc: Uint8Array }>(
      "SELECT status, feature_dim, feature_enc FROM voiceprint_templates WHERE user_id = ? ORDER BY created_at DESC",
      lilei.id,
    )!;
    assert.equal(tplRow.status, 'revoked');
    assert.equal(tplRow.feature_dim, 0);
    assert.equal(tplRow.feature_enc.length ?? 0, 0);

    const m3 = await createMeeting(fx.admin, { title: '撤销后匹配会议', participantIds: [lilei.id, wang.id] });
    const mat3 = await uploadAudio(fx.admin, m3.id, '撤销后.wav', twoSpeakerWav(440, 1320, 4000));
    await fx.server.drain();
    const d3 = ok(await fx.admin.get(`/api/meetings/${m3.id}`));
    const segs3 = d3.segments.filter((s: any) => s.materialId === mat3.id);
    assert.equal(segs3.length, 2);
    assert.ok(segs3.every((s: any) => s.matchStatus !== 'matched' && s.assignedUserId === null), '撤销后不再匹配');

    // 登记历史保留可查看
    vp = ok(await lilei.client.get('/api/me/voiceprint'));
    assert.ok(vp.enrollments.length >= 2);
  } finally {
    await mock.close();
    await fx.server.close();
    removeDir(fx.dataDir);
  }
});

test('阶段2：扩展音频格式上传（M4A/FLAC/WMA/MP4 音轨经 ffmpeg 解码转写）与文件头校验', async (t) => {
  const ffmpegBin = process.env.PERFI_FFMPEG_PATH || 'ffmpeg';
  const probe = spawnSync(ffmpegBin, ['-version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    t.skip('当前环境未找到 ffmpeg，跳过非 WAV 真实转码测试');
    return;
  }
  const { validateAudioFile } = await import('../server/src/lib/docparse.ts');
  // 魔数合法但较短的容器头应通过 validateAudioFile
  validateAudioFile('a.ogg', Buffer.concat([Buffer.from('OggS\0'), Buffer.alloc(64, 1)]));
  validateAudioFile('a.opus', Buffer.concat([Buffer.from('OggS\0'), Buffer.alloc(64, 2)]));
  validateAudioFile('a.amr', Buffer.from('#!AMR\n' + '0'.repeat(64)));
  validateAudioFile('a.webm', Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64, 3)]));
  assert.throws(() => validateAudioFile('bad.ogg', Buffer.alloc(64, 5)), /OGG 文件格式无效/);

  const fx = await bootstrap({ overrides: { extractMaxAttempts: 1, transcribeMaxAttempts: 2 } });
  const prevTmp = process.env.PERFI_TMP_DIR;
  const tmpDir = path.join(fx.dataDir, 'test-audio-tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  process.env.PERFI_TMP_DIR = tmpDir;
  try {
    const m = await createMeeting(fx.admin, { title: '多格式录音验证会', participantIds: [fx.adminUser.id] });
    // 伪造后缀、不支持格式与过小文件应在上传时直接 400
    expectStatus(await fx.admin.postForm(`/api/meetings/${m.id}/materials/audio`, fileForm('file', 'fake.m4a', Buffer.from('这只是文本不是音频内容，改名伪装成 m4a'))), 400);
    expectStatus(await fx.admin.postForm(`/api/meetings/${m.id}/materials/audio`, fileForm('file', 'fake.wma', Buffer.alloc(64, 7))), 400);
    expectStatus(await fx.admin.postForm(`/api/meetings/${m.id}/materials/audio`, fileForm('file', 'voice.silk', Buffer.from('#!SILK_V3' + '0'.repeat(64)))), 400);
    expectStatus(await fx.admin.postForm(`/api/meetings/${m.id}/materials/audio`, fileForm('file', 'tiny.mp3', Buffer.from('ID3'))), 400);

    const cases = [
      { name: '手机录音.m4a', args: ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.5', '-c:a', 'aac', '-b:a', '96k'] },
      { name: '无损录音.flac', args: ['-f', 'lavfi', '-i', 'sine=frequency=520:duration=2.5', '-c:a', 'flac'] },
      { name: '老式录音笔.wma', args: ['-f', 'lavfi', '-i', 'sine=frequency=600:duration=2.5', '-c:a', 'wmav2'] },
      { name: '会议录屏音轨.mp4', args: ['-f', 'lavfi', '-i', 'sine=frequency=660:duration=2.5', '-f', 'lavfi', '-i', 'color=c=black:s=96x96:d=2.5:r=10', '-c:a', 'aac', '-c:v', 'mpeg4', '-shortest'] },
    ];
    const matIds: string[] = [];
    for (const c of cases) {
      const out = path.join(tmpDir, c.name);
      const enc = spawnSync(ffmpegBin, ['-y', '-hide_banner', '-loglevel', 'error', ...c.args, out], { encoding: 'utf8' });
      assert.equal(enc.status, 0, `${c.name} 测试文件生成失败：${enc.stderr}`);
      const mat = await uploadAudio(fx.admin, m.id, c.name, fs.readFileSync(out));
      matIds.push(mat.id);
    }
    for (let i = 0; i < 5; i++) await fx.server.drain(10);
    for (const id of matIds) {
      const row = fx.server.app.core.db.get<{ status: string; duration_ms: number | null; error_message: string | null }>(
        'SELECT status, duration_ms, error_message FROM materials WHERE id = ?',
        id,
      )!;
      assert.equal(row.status, 'ready', `音频应转写完成：${row.error_message}`);
      assert.ok(row.duration_ms && Math.abs(row.duration_ms - 2500) < 400, `时长应从解码音频回填（约2500ms），实际 ${row.duration_ms}`);
    }
  } finally {
    if (prevTmp === undefined) delete process.env.PERFI_TMP_DIR;
    else process.env.PERFI_TMP_DIR = prevTmp;
    await fx.server.close();
    removeDir(fx.dataDir);
  }
});
