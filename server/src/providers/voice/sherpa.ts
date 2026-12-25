import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { ProviderError } from '../../lib/errors.ts';
import { cosineSimilarity } from './placeholder.ts';
import type { SampleCheckResult, VoiceAnalysis, VoiceEngine } from './types.ts';

export interface SherpaVoiceEngineConfig {
  segmentationModel: string;
  embeddingModel: string;
  /** Number of speakers when known; <= 0 means auto clustering. */
  numSpeakers?: number;
  numThreads?: number;
  clusterThreshold?: number;
  minDurationOn?: number;
  minDurationOff?: number;
  /** Hard timeout for a single inference request (default 10 minutes). */
  timeoutMs?: number;
}

interface WorkerAnalyzeResult {
  durationMs: number;
  segments: { startMs: number; endMs: number; speakerKey: string; solo: boolean }[];
  speakerEmbeddings: Record<string, number[]>;
  wholeEmbedding: number[];
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Inline worker script. sherpa-onnx-node runs ONNX inference synchronously on the calling thread,
 * so all native calls are isolated in a worker thread to keep the HTTP server responsive while
 * diarizing long meeting recordings.
 */
const WORKER_SCRIPT = `
const { workerData, parentPort } = require('node:worker_threads');
const { createRequire } = require('node:module');
const sherpa = createRequire(workerData.requireBase)('sherpa-onnx-node');
const cfg = workerData.config;
const RATE = 16000;

let diarizer = null;
let extractor = null;

function normalize(v) {
  let norm = 0;
  for (let i = 0; i < v.length; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm);
  if (norm > 1e-9) for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

function resample16k(input, sampleRate) {
  const samples = input instanceof Float32Array ? input : Float32Array.from(input);
  if (!sampleRate || sampleRate === RATE) return samples;
  const ratio = sampleRate / RATE;
  const outLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(samples.length - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = (samples[i0] || 0) * (1 - frac) + (samples[i1] || 0) * frac;
  }
  return out;
}

function getDiarizer() {
  if (!diarizer) {
    diarizer = new sherpa.OfflineSpeakerDiarization({
      segmentation: {
        pyannote: { model: cfg.segmentationModel },
        numThreads: cfg.numThreads,
        debug: false,
        provider: 'cpu',
      },
      embedding: {
        model: cfg.embeddingModel,
        numThreads: cfg.numThreads,
        debug: false,
        provider: 'cpu',
      },
      clustering: {
        numClusters: cfg.numSpeakers > 0 ? cfg.numSpeakers : -1,
        threshold: cfg.clusterThreshold,
      },
      minDurationOn: cfg.minDurationOn,
      minDurationOff: cfg.minDurationOff,
    });
  }
  return diarizer;
}

function getExtractor() {
  if (!extractor) {
    extractor = new sherpa.SpeakerEmbeddingExtractor({
      model: cfg.embeddingModel,
      numThreads: cfg.numThreads,
      debug: false,
      provider: 'cpu',
    });
  }
  return extractor;
}

function embed16k(samples) {
  const ex = getExtractor();
  const stream = ex.createStream();
  stream.acceptWaveform({ sampleRate: RATE, samples });
  stream.inputFinished();
  return normalize(Float32Array.from(ex.compute(stream)));
}

function analyze(input, sampleRate) {
  const samples = resample16k(input, sampleRate);
  const durationMs = Math.round((samples.length / RATE) * 1000);
  const dim = getExtractor().dim;
  const zero = new Float32Array(dim);
  const raw = getDiarizer().process(samples);
  const segments = [];
  for (const r of raw) {
    const startMs = Math.max(0, Math.round(r.start * 1000));
    const endMs = Math.min(durationMs, Math.round(r.end * 1000));
    if (endMs <= startMs) continue;
    segments.push({ startMs, endMs, speakerKey: 'P' + (r.speaker + 1), solo: true });
  }
  for (const seg of segments) {
    let overlap = 0;
    for (const other of segments) {
      if (other === seg || other.speakerKey === seg.speakerKey) continue;
      const o = Math.min(seg.endMs, other.endMs) - Math.max(seg.startMs, other.startMs);
      if (o > 0) overlap += o;
    }
    const dur = seg.endMs - seg.startMs;
    seg.solo = overlap <= Math.max(400, dur * 0.35);
  }
  const keys = Array.from(new Set(segments.map((s) => s.speakerKey))).sort();
  const speakerEmbeddings = {};
  for (const key of keys) {
    const list = segments.filter((s) => s.speakerKey === key);
    const solo = list.filter((s) => s.solo);
    const pool = (solo.length > 0 ? solo : list).slice().sort((a, b) => (b.endMs - b.startMs) - (a.endMs - a.startMs));
    const long = pool.filter((s) => s.endMs - s.startMs >= 600).slice(0, 3);
    const use = long.length > 0 ? long : pool.slice(0, 1);
    const acc = new Float32Array(dim);
    let total = 0;
    for (const seg of use) {
      const dur = seg.endMs - seg.startMs;
      const a = Math.max(0, Math.floor((seg.startMs / 1000) * RATE));
      const b = Math.min(samples.length, Math.ceil((seg.endMs / 1000) * RATE));
      if (b - a < RATE * 0.2) continue;
      const e = embed16k(samples.slice(a, b));
      for (let i = 0; i < acc.length; i++) acc[i] += e[i] * dur;
      total += dur;
    }
    speakerEmbeddings[key] = Array.from(total > 0 ? normalize(acc) : zero);
  }
  const wholeEmbedding = samples.length >= RATE * 0.3 ? embed16k(samples) : zero;
  return { durationMs, segments, speakerEmbeddings, wholeEmbedding: Array.from(wholeEmbedding) };
}

parentPort.on('message', (msg) => {
  try {
    if (msg.op === 'probe') {
      const dim = getExtractor().dim;
      getDiarizer();
      parentPort.postMessage({ id: msg.id, ok: true, result: { dim, version: sherpa.version } });
    } else if (msg.op === 'embed') {
      const samples = resample16k(msg.samples, msg.sampleRate);
      parentPort.postMessage({ id: msg.id, ok: true, result: Array.from(embed16k(samples)) });
    } else if (msg.op === 'analyze') {
      parentPort.postMessage({ id: msg.id, ok: true, result: analyze(msg.samples, msg.sampleRate) });
    } else {
      parentPort.postMessage({ id: msg.id, ok: false, error: 'unknown op' });
    }
  } catch (e) {
    parentPort.postMessage({ id: msg.id, ok: false, error: e && e.message ? e.message : String(e) });
  }
});
`;

function modelLabel(modelPath: string): string {
  const base = path.basename(modelPath);
  if (base === 'model.onnx' || base === 'model.int8.onnx') return path.basename(path.dirname(modelPath));
  return base.replace(/\.onnx$/i, '');
}

export class SherpaVoiceEngine implements VoiceEngine {
  name = 'sherpa-onnx';
  version: string;
  readonly config: Required<SherpaVoiceEngineConfig>;

  private worker: Worker | null = null;
  private pending = new Map<number, PendingRequest>();
  private seq = 0;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(cfg: SherpaVoiceEngineConfig) {
    if (!cfg.segmentationModel) throw new ProviderError('config', 'sherpa-onnx 未配置说话人分割模型（pyannote segmentation）');
    if (!cfg.embeddingModel) throw new ProviderError('config', 'sherpa-onnx 未配置声纹嵌入模型（speaker embedding）');
    if (!fs.existsSync(cfg.segmentationModel)) throw new ProviderError('config', `未找到 sherpa-onnx 说话人分割模型：${cfg.segmentationModel}`);
    if (!fs.existsSync(cfg.embeddingModel)) throw new ProviderError('config', `未找到 sherpa-onnx 声纹嵌入模型：${cfg.embeddingModel}`);
    const numThreads = Math.max(1, Math.min(8, Math.floor(cfg.numThreads ?? 4)));
    this.config = {
      segmentationModel: cfg.segmentationModel,
      embeddingModel: cfg.embeddingModel,
      numSpeakers: Number.isFinite(cfg.numSpeakers) ? Math.floor(cfg.numSpeakers as number) : -1,
      numThreads,
      clusterThreshold: cfg.clusterThreshold ?? 0.6,
      minDurationOn: cfg.minDurationOn ?? 0.3,
      minDurationOff: cfg.minDurationOff ?? 0.5,
      timeoutMs: cfg.timeoutMs ?? 600000,
    };
    this.version = `sherpa-onnx:${modelLabel(cfg.segmentationModel).replace(/^sherpa-onnx-/, '')}+${modelLabel(cfg.embeddingModel)}`;
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(WORKER_SCRIPT, {
      eval: true,
      workerData: {
        requireBase: import.meta.url,
        config: {
          segmentationModel: this.config.segmentationModel,
          embeddingModel: this.config.embeddingModel,
          numSpeakers: this.config.numSpeakers,
          numThreads: this.config.numThreads,
          clusterThreshold: this.config.clusterThreshold,
          minDurationOn: this.config.minDurationOn,
          minDurationOff: this.config.minDurationOff,
        },
      },
    });
    worker.unref();
    worker.on('message', (msg: { id?: number; ok?: boolean; result?: unknown; error?: string }) => {
      if (typeof msg?.id !== 'number') return;
      const req = this.pending.get(msg.id);
      if (!req) return;
      this.pending.delete(msg.id);
      clearTimeout(req.timer);
      if (msg.ok) req.resolve(msg.result);
      else req.reject(new ProviderError('server', `sherpa-onnx 推理失败：${msg.error || '未知错误'}`));
    });
    const failAll = (err: Error): void => {
      if (this.worker === worker) this.worker = null;
      for (const req of this.pending.values()) {
        clearTimeout(req.timer);
        req.reject(err);
      }
      this.pending.clear();
    };
    worker.on('error', (e) => failAll(new ProviderError('config', `sherpa-onnx 运行时错误：${e.message}`)));
    worker.on('exit', (code) => {
      if (this.pending.size > 0) failAll(new ProviderError('server', `sherpa-onnx 工作线程已退出（退出码 ${code}）`));
      else if (this.worker === worker) this.worker = null;
    });
    this.worker = worker;
    return worker;
  }

  private request<T>(op: 'analyze' | 'embed' | 'probe', payload: Record<string, unknown> = {}): Promise<T> {
    let worker: Worker;
    try {
      worker = this.ensureWorker();
    } catch (e) {
      return Promise.reject(new ProviderError('config', `无法启动 sherpa-onnx 运行时：${e instanceof Error ? e.message : '未知错误'}`));
    }
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ProviderError('timeout', 'sherpa-onnx 处理超时'));
      }, this.config.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      try {
        worker.postMessage({ id, op, ...payload });
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new ProviderError('server', `无法向 sherpa-onnx 发送任务：${e instanceof Error ? e.message : '未知错误'}`));
        return;
      }
      this.scheduleIdle();
    });
  }

  private scheduleIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) this.dispose();
    }, 60000);
    this.idleTimer.unref?.();
  }

  dispose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const worker = this.worker;
    this.worker = null;
    if (worker) void worker.terminate().catch(() => undefined);
  }

  /** Loads both models once and returns the embedding dimension; used by the admin config test. */
  async probe(): Promise<{ dim: number; runtimeVersion: string }> {
    const r = await this.request<{ dim: number; version: string }>('probe');
    return { dim: r.dim, runtimeVersion: r.version };
  }

  async analyze(samples: Float32Array, sampleRate: number): Promise<VoiceAnalysis> {
    if (!samples || samples.length === 0) {
      return { durationMs: 0, segments: [], speakerCount: 0, speakerEmbeddings: {} };
    }
    const res = await this.request<WorkerAnalyzeResult>('analyze', { samples, sampleRate });
    const speakerEmbeddings: Record<string, Float32Array> = {};
    for (const [key, vec] of Object.entries(res.speakerEmbeddings ?? {})) {
      speakerEmbeddings[key] = Float32Array.from(vec);
    }
    const zero = new Float32Array(Object.values(speakerEmbeddings)[0]?.length ?? 0);
    const segments = (res.segments ?? []).map((s) => ({
      startMs: s.startMs,
      endMs: s.endMs,
      speakerKey: s.speakerKey,
      solo: s.solo,
      embedding: speakerEmbeddings[s.speakerKey] ?? zero,
    }));
    const keys = Object.keys(speakerEmbeddings);
    return {
      durationMs: res.durationMs,
      segments,
      speakerCount: keys.length,
      speakerEmbeddings,
      wholeEmbedding: Float32Array.from(res.wholeEmbedding ?? []),
    };
  }

  async embed(samples: Float32Array, sampleRate: number): Promise<Float32Array> {
    if (!samples || samples.length === 0) return new Float32Array(0);
    const vec = await this.request<number[]>('embed', { samples, sampleRate });
    return Float32Array.from(vec);
  }

  async checkSample(
    samples: Float32Array,
    sampleRate: number,
    opts: { minMs: number; maxMs: number },
  ): Promise<SampleCheckResult> {
    const issues: string[] = [];
    const durationMs = Math.round((samples.length / sampleRate) * 1000);
    if (durationMs < opts.minMs) issues.push(`录音过短（${(durationMs / 1000).toFixed(1)} 秒，需至少 ${(opts.minMs / 1000).toFixed(0)} 秒）`);
    if (durationMs > opts.maxMs) issues.push(`录音过长（${(durationMs / 1000).toFixed(1)} 秒，最多 ${(opts.maxMs / 1000).toFixed(0)} 秒）`);
    let sumSq = 0;
    let clipped = 0;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      sumSq += s * s;
      if (Math.abs(s) > 0.985) clipped += 1;
    }
    const rms = samples.length ? Math.sqrt(sumSq / samples.length) : 0;
    if (rms < 0.004) issues.push('音量过低或近似静音');
    if (samples.length > 0 && clipped / samples.length > 0.02) issues.push('录音存在削波失真，请降低音量后重录');
    if (durationMs < 1000) {
      return { ok: false, issues: [...new Set(issues.length > 0 ? issues : ['录音过短，无法提取声纹特征'])], durationMs, embedding: null };
    }
    const analysis = await this.analyze(samples, sampleRate);
    if (analysis.segments.length === 0) {
      issues.push('未检测到有效语音');
      return { ok: false, issues: [...new Set(issues)], durationMs, embedding: null };
    }
    if (analysis.speakerCount > 1) issues.push('检测到多名说话人，请使用本人单人录音');
    if (analysis.segments.some((s) => !s.solo)) issues.push('检测到多人重叠/混说或噪声过大，请重新录制');
    let embedding = analysis.wholeEmbedding && analysis.wholeEmbedding.length > 0 ? analysis.wholeEmbedding : null;
    if (!embedding || embedding.every((v) => v === 0)) {
      embedding = await this.embed(samples, sampleRate);
    }
    return { ok: issues.length === 0, issues: [...new Set(issues)], durationMs, embedding };
  }

  compare(a: Float32Array, b: Float32Array): number {
    return cosineSimilarity(a, b);
  }
}

/** Backwards-compatible alias for the old reserved adapter name. */
export const SherpaCliVoiceEngine = SherpaVoiceEngine;
