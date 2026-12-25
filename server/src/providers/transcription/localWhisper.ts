import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ensureWav16kMono, parseWav } from '../../lib/audio.ts';
import { ProviderError } from '../../lib/errors.ts';
import type { VoiceEngine } from '../voice/types.ts';
import type { RawTranscriptSegment, TranscribeInput, TranscribeProvider, TranscribeResult } from './types.ts';

interface WhisperSegment {
  startMs: number;
  endMs: number;
  text: string;
}

export function alignSpeakersByOverlap(
  segments: { startMs: number; endMs: number; text: string }[],
  diarization: { startMs: number; endMs: number; speakerKey: string; solo: boolean }[],
): RawTranscriptSegment[] {
  return segments.map((seg) => {
    let best: { startMs: number; endMs: number; speakerKey: string; solo: boolean } | null = null;
    let bestOverlap = 0;
    for (const d of diarization) {
      const overlap = Math.max(0, Math.min(seg.endMs, d.endMs) - Math.max(seg.startMs, d.startMs));
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        best = d;
      }
    }
    return {
      startMs: seg.startMs,
      endMs: seg.endMs,
      speakerKey: best?.speakerKey ?? 'P1',
      text: seg.text,
      solo: best ? best.solo : true,
    };
  });
}

function runWhisper(bin: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) {
      reject(new ProviderError('config', `无法启动 whisper.cpp：${e instanceof Error ? e.message : '未知错误'}`));
      return;
    }
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill('SIGKILL');
      reject(new ProviderError('timeout', 'whisper.cpp 转写超时'));
    }, timeoutMs);
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    child.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new ProviderError('config', `无法启动 whisper.cpp（${bin}）：${e.message}`));
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new ProviderError('server', `whisper.cpp 转写失败（退出码 ${code}）：${stderr.split('\n').slice(-2).join(' ').trim()}`));
    });
  });
}

export class LocalWhisperProvider implements TranscribeProvider {
  name = 'local-whisper.cpp';
  version: string;
  whisperBin: string;
  modelPath: string;
  ffmpegPath: string | null;
  timeoutMs: number;
  voiceEngine: VoiceEngine;

  constructor(cfg: { whisperBin: string; modelPath: string; ffmpegPath: string | null; timeoutMs: number; voiceEngine: VoiceEngine }) {
    this.whisperBin = cfg.whisperBin;
    this.modelPath = cfg.modelPath;
    this.ffmpegPath = cfg.ffmpegPath;
    this.timeoutMs = cfg.timeoutMs;
    this.voiceEngine = cfg.voiceEngine;
    this.version = `whisper.cpp:${path.basename(cfg.modelPath || 'unset')}`;
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    if (!this.whisperBin) throw new ProviderError('config', '本地 whisper.cpp 未配置可执行文件路径');
    if (!this.modelPath) throw new ProviderError('config', '本地 whisper.cpp 未配置模型文件路径');
    if (!fs.existsSync(this.whisperBin)) throw new ProviderError('config', `未找到 whisper.cpp 可执行文件：${this.whisperBin}`);
    if (!fs.existsSync(this.modelPath)) throw new ProviderError('config', `未找到 whisper.cpp 模型文件：${this.modelPath}`);
    const tmpDir = fs.mkdtempSync(path.join((process.env.PERFI_TMP_DIR || os.tmpdir()), 'perfi-whisper-'));
    try {
      input.onProgress?.(10);
      const wavPath = await ensureWav16kMono(input.audioPath, input.filename, { ffmpegPath: this.ffmpegPath ?? undefined, outPath: path.join(tmpDir, 'audio.wav') });
      input.onProgress?.(25);
      const outPrefix = path.join(tmpDir, 'result');
      await runWhisper(
        this.whisperBin,
        ['-m', this.modelPath, '-f', wavPath, '-l', input.language || 'zh', '-oj', '-of', outPrefix],
        this.timeoutMs * 4,
      );
      input.onProgress?.(70);
      const jsonPath = `${outPrefix}.json`;
      if (!fs.existsSync(jsonPath)) throw new ProviderError('invalid_response', 'whisper.cpp 未生成 JSON 结果文件');
      let parsed: unknown;
      try {
        parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      } catch {
        throw new ProviderError('invalid_response', 'whisper.cpp 输出 JSON 无法解析');
      }
      const rawList = (parsed as { transcription?: unknown[]; segments?: unknown[] })?.transcription ?? (parsed as { segments?: unknown[] })?.segments;
      if (!Array.isArray(rawList)) throw new ProviderError('invalid_response', 'whisper.cpp 输出结构异常');
      const segs: WhisperSegment[] = [];
      for (const item of rawList) {
        const rec = item as Record<string, unknown>;
        const offsets = rec.offsets as { from?: number; to?: number } | undefined;
        const text = typeof rec.text === 'string' ? rec.text.trim() : '';
        if (!text) continue;
        let startMs = 0;
        let endMs = 0;
        if (offsets && typeof offsets.from === 'number' && typeof offsets.to === 'number') {
          startMs = offsets.from;
          endMs = offsets.to;
        } else if (typeof rec.start === 'number' && typeof rec.end === 'number') {
          startMs = Math.round(rec.start * 1000);
          endMs = Math.round(rec.end * 1000);
        }
        segs.push({ startMs, endMs, text });
      }
      if (segs.length === 0) throw new ProviderError('invalid_response', 'whisper.cpp 未返回有效转写片段');
      input.onProgress?.(80);
      const decoded = parseWav(fs.readFileSync(wavPath));
      const analysis = await this.voiceEngine.analyze(decoded.samples, decoded.sampleRate);
      const diarization = analysis.segments.map((s) => ({ startMs: s.startMs, endMs: s.endMs, speakerKey: s.speakerKey, solo: s.solo }));
      const aligned = diarization.length > 0 ? alignSpeakersByOverlap(segs, diarization) : segs.map((s) => ({ ...s, speakerKey: 'P1', solo: true }));
      input.onProgress?.(95);
      return { segments: aligned, engine: 'whisper.cpp', modelVersion: this.version, durationMs: decoded.durationMs };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}
