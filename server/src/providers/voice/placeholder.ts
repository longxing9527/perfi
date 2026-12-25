import type { SampleCheckResult, VoiceAnalysis, VoiceAnalysisSegment, VoiceEngine } from './types.ts';

/**
 * Placeholder local voice engine: lightweight DSP (energy VAD + spectral embedding + cosine clustering).
 * It runs fully offline on CPU without any model weights and is good enough to exercise diarization,
 * voiceprint enrollment and matching in tests/demos. It is NOT a production-grade recognizer; install
 * whisper.cpp/sherpa-onnx adapters for real speech quality.
 */
export const PLACEHOLDER_ENGINE_NAME = 'placeholder-dsp';
export const PLACEHOLDER_MODEL_VERSION = 'dsp-v1';

const FRAME_LEN = 1024;
const HOP = 512;
const BINS = 128;
const FRAME_MS = (FRAME_LEN / 16000) * 1000;
const HOP_MS = (HOP / 16000) * 1000;

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  let j = 0;
  for (let i = 1; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let k = 0; k < len / 2; k++) {
        const uRe = re[i + k];
        const uIm = im[i + k];
        const vRe = re[i + k + len / 2] * curRe - im[i + k + len / 2] * curIm;
        const vIm = re[i + k + len / 2] * curIm + im[i + k + len / 2] * curRe;
        re[i + k] = uRe + vRe;
        im[i + k] = uIm + vIm;
        re[i + k + len / 2] = uRe - vRe;
        im[i + k + len / 2] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

function normalize(v: Float32Array): Float32Array {
  let norm = 0;
  for (let i = 0; i < v.length; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm);
  if (norm < 1e-9) return v;
  for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na < 1e-12 || nb < 1e-12) return 0;
  return dot / Math.sqrt(na * nb);
}

interface Frame {
  energy: number;
  vec: Float32Array;
  mag: Float64Array;
}

function computeFrames(samples: Float32Array, sampleRate: number): Frame[] {
  // Resample linear to 16k if needed.
  const rate = sampleRate === 16000 ? 16000 : 16000;
  let data = samples;
  if (sampleRate !== 16000) {
    const ratio = sampleRate / 16000;
    const len = Math.max(1, Math.floor(samples.length / ratio));
    const out = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const pos = i * ratio;
      const i0 = Math.floor(pos);
      const i1 = Math.min(samples.length - 1, i0 + 1);
      const frac = pos - i0;
      out[i] = samples[i0] * (1 - frac) + samples[i1] * frac;
    }
    data = out;
  }
  void rate;
  const frames: Frame[] = [];
  const win = new Float64Array(FRAME_LEN);
  for (let i = 0; i < FRAME_LEN; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME_LEN - 1));
  const count = Math.max(1, Math.ceil(data.length / HOP));
  for (let f = 0; f < count; f++) {
    const start = f * HOP;
    const re = new Float64Array(FRAME_LEN);
    const im = new Float64Array(FRAME_LEN);
    let energy = 0;
    let n = 0;
    for (let i = 0; i < FRAME_LEN; i++) {
      const s = start + i < data.length ? data[start + i] : 0;
      if (start + i < data.length) {
        energy += s * s;
        n += 1;
      }
      re[i] = s * win[i];
    }
    energy = Math.sqrt(energy / Math.max(1, n));
    fft(re, im);
    const vec = new Float32Array(BINS);
    const mag = new Float64Array(BINS);
    for (let b = 0; b < BINS; b++) {
      const bin = b + 1;
      const m = Math.sqrt(re[bin] * re[bin] + im[bin] * im[bin]);
      mag[b] = m;
      vec[b] = m;
    }
    normalize(vec);
    frames.push({ energy, vec, mag });
  }
  return frames;
}

interface RawSegment {
  startFrame: number;
  endFrame: number;
  startMs: number;
  endMs: number;
}

function detectSegments(frames: Frame[], totalMs: number): RawSegment[] {
  const energies = frames.map((f) => f.energy);
  const maxE = Math.max(...energies, 0);
  if (maxE < 0.0005) return [];
  const threshold = Math.max(maxE * 0.05, 0.002);
  const gapFrames = Math.floor(350 / HOP_MS);
  const minFrames = Math.max(1, Math.floor(400 / HOP_MS));
  const runs: { start: number; end: number }[] = [];
  let cur: { start: number; end: number } | null = null;
  for (let i = 0; i < frames.length; i++) {
    if (energies[i] > threshold) {
      if (!cur) cur = { start: i, end: i };
      else cur.end = i;
    } else if (cur && i - cur.end > gapFrames) {
      runs.push(cur);
      cur = null;
    }
  }
  if (cur) runs.push(cur);
  const out: RawSegment[] = [];
  for (const r of runs) {
    if (r.end - r.start + 1 < minFrames) continue;
    out.push({
      startFrame: r.start,
      endFrame: r.end,
      startMs: Math.round(r.start * HOP_MS),
      endMs: Math.min(Math.round(totalMs), Math.round(r.end * HOP_MS + FRAME_MS)),
    });
  }
  return out;
}

function segmentEmbedding(frames: Frame[], seg: RawSegment): Float32Array {
  const acc = new Float32Array(BINS);
  let n = 0;
  for (let i = seg.startFrame; i <= seg.endFrame && i < frames.length; i++) {
    for (let b = 0; b < BINS; b++) acc[b] += frames[i].vec[b];
    n += 1;
  }
  if (n > 0) for (let b = 0; b < BINS; b++) acc[b] /= n;
  return normalize(acc);
}

function detectSolo(frames: Frame[], seg: RawSegment): boolean {
  const avg = new Float64Array(BINS);
  let n = 0;
  for (let i = seg.startFrame; i <= seg.endFrame && i < frames.length; i++) {
    for (let b = 0; b < BINS; b++) avg[b] += frames[i].mag[b];
    n += 1;
  }
  if (n === 0) return false;
  let max = 0;
  for (let b = 0; b < BINS; b++) {
    avg[b] /= n;
    if (avg[b] > max) max = avg[b];
  }
  if (max <= 0) return false;
  const peaks: number[] = [];
  for (let b = 1; b < BINS - 1; b++) {
    const v = avg[b] / max;
    if (v >= 0.22 && avg[b] >= avg[b - 1] && avg[b] >= avg[b + 1]) {
      if (!peaks.some((p) => Math.abs(p - b) < 4)) peaks.push(b);
    }
  }
  return peaks.length <= 1;
}

function clusterSegments(segments: { startMs: number; endMs: number; embedding: Float32Array; solo: boolean }[]): VoiceAnalysisSegment[] {
  const THRESH = 0.86;
  const clusters: { key: string; centroid: Float32Array; members: number[] }[] = [];
  const keyByIndex = new Map<number, string>();
  for (let i = 0; i < segments.length; i++) {
    let best = -1;
    let bestScore = -1;
    for (let c = 0; c < clusters.length; c++) {
      const s = cosineSimilarity(segments[i].embedding, clusters[c].centroid);
      if (s > bestScore) {
        bestScore = s;
        best = c;
      }
    }
    if (best >= 0 && bestScore >= THRESH) {
      clusters[best].members.push(i);
      keyByIndex.set(i, clusters[best].key);
    } else {
      const key = `P${clusters.length + 1}`;
      clusters.push({ key, centroid: Float32Array.from(segments[i].embedding), members: [i] });
      keyByIndex.set(i, key);
    }
  }
  // Recompute centroids & reassign once.
  for (const c of clusters) {
    const acc = new Float32Array(BINS);
    for (const idx of c.members) for (let b = 0; b < BINS; b++) acc[b] += segments[idx].embedding[b];
    c.centroid = normalize(acc);
  }
  for (let i = 0; i < segments.length; i++) {
    let best = -1;
    let bestScore = -1;
    for (let c = 0; c < clusters.length; c++) {
      const s = cosineSimilarity(segments[i].embedding, clusters[c].centroid);
      if (s > bestScore) {
        bestScore = s;
        best = c;
      }
    }
    if (best >= 0 && bestScore >= THRESH) keyByIndex.set(i, clusters[best].key);
  }
  return segments.map((s, i) => ({ ...s, speakerKey: keyByIndex.get(i) ?? 'P1' }));
}

export class PlaceholderVoiceEngine implements VoiceEngine {
  name = PLACEHOLDER_ENGINE_NAME;
  version = PLACEHOLDER_MODEL_VERSION;
  fallbackReason?: string;

  analyze(samples: Float32Array, sampleRate: number): VoiceAnalysis {
    const durationMs = Math.round((samples.length / sampleRate) * 1000);
    const frames = computeFrames(samples, sampleRate);
    const rawSegs = detectSegments(frames, durationMs);
    const base = rawSegs.map((seg) => ({
      startMs: seg.startMs,
      endMs: seg.endMs,
      embedding: segmentEmbedding(frames, seg),
      solo: detectSolo(frames, seg),
    }));
    const clustered = clusterSegments(base);
    const speakerEmbeddings: Record<string, Float32Array> = {};
    const keys = [...new Set(clustered.map((s) => s.speakerKey))];
    for (const key of keys) {
      const acc = new Float32Array(BINS);
      let total = 0;
      for (const s of clustered) {
        if (s.speakerKey !== key) continue;
        if (!s.solo) continue;
        const w = Math.max(1, s.endMs - s.startMs);
        for (let b = 0; b < BINS; b++) acc[b] += s.embedding[b] * w;
        total += w;
      }
      if (total > 0) normalize(acc);
      speakerEmbeddings[key] = acc;
    }
    return {
      durationMs,
      segments: clustered,
      speakerCount: keys.length,
      speakerEmbeddings,
    };
  }

  checkSample(samples: Float32Array, sampleRate: number, opts: { minMs: number; maxMs: number }): SampleCheckResult {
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
    const analysis = this.analyze(samples, sampleRate);
    if (analysis.segments.length === 0) {
      issues.push('未检测到有效语音');
      return { ok: false, issues: [...new Set(issues)], durationMs, embedding: null };
    }
    if (analysis.speakerCount > 1) issues.push('检测到多名说话人，请使用本人单人录音');
    if (analysis.segments.some((s) => !s.solo)) issues.push('检测到多人重叠/混说或噪声过大，请重新录制');
    const acc = new Float32Array(BINS);
    let total = 0;
    for (const seg of analysis.segments) {
      const w = Math.max(1, seg.endMs - seg.startMs);
      for (let b = 0; b < BINS; b++) acc[b] += seg.embedding[b] * w;
      total += w;
    }
    if (total > 0) normalize(acc);
    return { ok: issues.length === 0, issues: [...new Set(issues)], durationMs, embedding: acc };
  }

  compare(a: Float32Array, b: Float32Array): number {
    return cosineSimilarity(a, b);
  }
}

export function meanEmbedding(embeddings: Float32Array[]): Float32Array {
  const acc = new Float32Array(embeddings[0]?.length ?? BINS);
  for (const e of embeddings) for (let i = 0; i < acc.length; i++) acc[i] += e[i];
  return normalize(acc);
}
