import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseWav } from '../server/src/lib/audio.ts';
import { DEFAULT_SHERPA_EMBEDDING_MODEL, DEFAULT_SHERPA_SEGMENTATION_MODEL, probeVoiceEngine } from '../server/src/providers/voice/index.ts';
import { SherpaVoiceEngine } from '../server/src/providers/voice/sherpa.ts';

const hasModels = fs.existsSync(DEFAULT_SHERPA_SEGMENTATION_MODEL) && fs.existsSync(DEFAULT_SHERPA_EMBEDDING_MODEL);

function sineWav(seconds: number, freq = 440, rate = 16000): Buffer {
  const n = Math.round(seconds * rate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 8000), 44 + i * 2);
  return buf;
}

test('sherpa-onnx：配置探测在模型缺失时给出明确错误', async () => {
  const res = await probeVoiceEngine({
    diarizationEngine: 'sherpa',
    sherpaSegmentationModel: '/nonexistent/segmentation/model.onnx',
    sherpaEmbeddingModel: '/nonexistent/embedding/model.onnx',
  });
  assert.equal(res.ok, false);
  assert.match(res.message, /未找到说话人分割模型/);
});

test('sherpa-onnx：模型加载、声纹嵌入与样本校验', { skip: hasModels ? false : '未安装 sherpa-onnx 模型（~/perfi-models/sherpa-models）' }, async () => {
  const probe = await probeVoiceEngine({
    diarizationEngine: 'sherpa',
    sherpaSegmentationModel: DEFAULT_SHERPA_SEGMENTATION_MODEL,
    sherpaEmbeddingModel: DEFAULT_SHERPA_EMBEDDING_MODEL,
    sherpaNumSpeakers: '-1',
  });
  assert.equal(probe.ok, true, probe.message);
  assert.match(probe.message, /声纹维度 192/);

  const engine = new SherpaVoiceEngine({
    segmentationModel: DEFAULT_SHERPA_SEGMENTATION_MODEL,
    embeddingModel: DEFAULT_SHERPA_EMBEDDING_MODEL,
    numSpeakers: -1,
    numThreads: 2,
  });
  try {
    const info = await engine.probe();
    assert.equal(info.dim, 192);
    const wav = parseWav(sineWav(2));
    const emb = await engine.embed(wav.samples, wav.sampleRate);
    assert.equal(emb.length, 192);
    const norm = Math.hypot(...emb);
    assert.ok(Math.abs(norm - 1) < 0.01, `声纹向量应归一化，实际范数 ${norm}`);
    assert.ok(engine.compare(emb, emb) > 0.999);
    const analysis = await engine.analyze(wav.samples, wav.sampleRate);
    assert.equal(analysis.durationMs, 2000);
    assert.ok(Array.isArray(analysis.segments));
    assert.equal(analysis.wholeEmbedding?.length, 192);
    const short = await engine.checkSample(new Float32Array(8000), 16000, { minMs: 3000, maxMs: 180000 });
    assert.equal(short.ok, false);
    assert.match(short.issues.join('；'), /过短/);
  } finally {
    engine.dispose();
  }
});
