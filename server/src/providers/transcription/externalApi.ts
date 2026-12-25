import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cropAudioToWav, decodeAudioFile } from '../../lib/audio.ts';
import { ProviderError } from '../../lib/errors.ts';
import type { VoiceEngine } from '../voice/types.ts';
import { alignSpeakersByOverlap } from './localWhisper.ts';
import type { RawTranscriptSegment, TranscribeInput, TranscribeProvider, TranscribeResult } from './types.ts';

export interface TranscriptionApiConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  ffmpegPath: string | null;
  voiceEngine: VoiceEngine;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export class ExternalApiTranscriptionProvider implements TranscribeProvider {
  name = 'external-transcription-api';
  version: string;
  cfg: TranscriptionApiConfig;

  constructor(cfg: TranscriptionApiConfig) {
    this.cfg = cfg;
    this.version = `external-api:${cfg.model}`;
  }

  private endpoint(): string {
    const base = this.cfg.baseUrl.replace(/\/+$/, '');
    if (/\/audio\/transcriptions$/.test(base)) return base;
    return `${base}/audio/transcriptions`;
  }

  private async callApi(buffer: Buffer, filename: string, responseFormat: string, language: string): Promise<unknown> {
    if (!this.cfg.baseUrl || !this.cfg.model) throw new ProviderError('config', '独立转写 API 未配置 Base URL 或模型名');
    if (!this.cfg.apiKey) throw new ProviderError('auth', '独立转写 API 未配置 API Key');
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(buffer)]), filename || 'audio.wav');
    form.append('model', this.cfg.model);
    form.append('language', language);
    form.append('response_format', responseFormat);
    if (responseFormat === 'verbose_json') {
      form.append('timestamp_granularities[]', 'segment');
    }
    let res: Response;
    try {
      res = await fetch(this.endpoint(), {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.cfg.apiKey}` },
        body: form,
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
      });
    } catch (e) {
      const name = e instanceof Error ? e.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') throw new ProviderError('timeout', '独立转写 API 请求超时');
      throw new ProviderError('network', `无法连接独立转写 API：${e instanceof Error ? e.message : '网络错误'}`);
    }
    const raw = await res.text().catch(() => '');
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) throw new ProviderError('auth', `独立转写 API 鉴权失败（HTTP ${res.status}）`, res.status);
      if (res.status === 429) throw new ProviderError('rate_limit', '独立转写 API 限流（HTTP 429）', res.status);
      if (res.status === 408 || res.status === 504) throw new ProviderError('timeout', `独立转写 API 超时（HTTP ${res.status}）`, res.status);
      if (res.status >= 500) throw new ProviderError('server', `独立转写 API 服务异常（HTTP ${res.status}）`, res.status);
      throw new ProviderError('http', `独立转写 API 请求失败（HTTP ${res.status}）`, res.status);
    }
    try {
      const parsed = JSON.parse(raw);
      return parsed;
    } catch {
      if (responseFormat === 'text' || responseFormat === 'json') return { text: raw };
      throw new ProviderError('invalid_response', '独立转写 API 响应不是有效的 JSON');
    }
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    const buf = fs.readFileSync(input.audioPath);
    const language = input.language || 'zh';
    input.onProgress?.(10);
    let decoded;
    try {
      decoded = await decodeAudioFile(input.audioPath, input.filename, { ffmpegPath: this.cfg.ffmpegPath ?? undefined });
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      throw new ProviderError('audio_decode', e instanceof Error ? e.message : '音频解码失败');
    }
    const durationMs = decoded.durationMs;
    input.onProgress?.(25);

    // 1) Try a timestamped verbose response first.
    const verbose = await this.callApi(buf, input.filename, 'verbose_json', language);
    let rawSegments: { startMs: number; endMs: number; text: string; speakerKey?: string; solo?: boolean }[] = [];
    if (isRecord(verbose)) {
      const segs = verbose.segments;
      if (Array.isArray(segs) && segs.length > 0) {
        for (const s of segs) {
          if (!isRecord(s)) continue;
          if (typeof s.start !== 'number' || typeof s.end !== 'number') continue;
          const text = typeof s.text === 'string' ? s.text.trim() : '';
          if (!text) continue;
          const speakerRaw = typeof s.speaker === 'string' ? s.speaker : typeof s.speaker_label === 'string' ? s.speaker_label : null;
          rawSegments.push({
            startMs: Math.round(s.start * 1000),
            endMs: Math.round(s.end * 1000),
            text,
            ...(speakerRaw ? { speakerKey: `API:${speakerRaw}` } : {}),
          });
        }
      }
    }
    input.onProgress?.(55);

    if (rawSegments.length > 0) {
      let aligned: RawTranscriptSegment[];
      if (rawSegments.every((s) => s.speakerKey)) {
        aligned = rawSegments.map((s) => ({ startMs: s.startMs, endMs: s.endMs, speakerKey: s.speakerKey!, text: s.text, solo: true }));
      } else {
        const analysis = await this.cfg.voiceEngine.analyze(decoded.samples, decoded.sampleRate);
        const diarization = analysis.segments.map((s) => ({ startMs: s.startMs, endMs: s.endMs, speakerKey: s.speakerKey, solo: s.solo }));
        aligned = diarization.length > 0 ? alignSpeakersByOverlap(rawSegments, diarization) : rawSegments.map((s) => ({ ...s, speakerKey: 'P1', solo: true }));
      }
      input.onProgress?.(95);
      return { segments: aligned, engine: 'external-transcription-api', modelVersion: this.version, durationMs };
    }

    // 2) No timestamps: diarize first, then transcribe each speaker segment separately.
    const analysis = await this.cfg.voiceEngine.analyze(decoded.samples, decoded.sampleRate);
    const segments: RawTranscriptSegment[] = [];
    const tmpDir = fs.mkdtempSync(path.join((process.env.PERFI_TMP_DIR || os.tmpdir()), 'perfi-transcribe-'));
    try {
      if (analysis.segments.length === 0) {
        const single = await this.callApi(buf, input.filename, 'json', language);
        const text = isRecord(single) && typeof single.text === 'string' ? single.text.trim() : '';
        if (!text) throw new ProviderError('invalid_response', '独立转写 API 返回空结果');
        segments.push({ startMs: 0, endMs: durationMs, speakerKey: 'P1', text, solo: true });
      } else {
        let idx = 0;
        for (const seg of analysis.segments) {
          idx += 1;
          const cropPath = path.join(tmpDir, `seg_${idx}.wav`);
          await cropAudioToWav(input.audioPath, input.filename, seg.startMs, seg.endMs, cropPath, { ffmpegPath: this.cfg.ffmpegPath ?? undefined });
          const cropBuf = fs.readFileSync(cropPath);
          const res = await this.callApi(cropBuf, `segment_${idx}.wav`, 'json', language);
          let text = '';
          if (isRecord(res) && typeof res.text === 'string') text = res.text.trim();
          else if (typeof res === 'string') text = res.trim();
          if (!text) continue;
          segments.push({ startMs: seg.startMs, endMs: seg.endMs, speakerKey: seg.speakerKey, text, solo: seg.solo });
          input.onProgress?.(55 + Math.round((idx / analysis.segments.length) * 40));
        }
      }
      if (segments.length === 0) throw new ProviderError('invalid_response', '独立转写 API 未返回有效转写片段');
      return { segments, engine: 'external-transcription-api', modelVersion: this.version, durationMs };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}
