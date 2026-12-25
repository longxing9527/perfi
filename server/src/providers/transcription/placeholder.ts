import { decodeAudioFile } from '../../lib/audio.ts';
import type { VoiceEngine } from '../voice/types.ts';
import type { TranscribeInput, TranscribeProvider, TranscribeResult } from './types.ts';

/**
 * Local placeholder transcription: runs fully offline (no network, no models).
 * It performs speaker segmentation/timing but does NOT recognize speech; text is an explicit placeholder.
 * Configure whisper.cpp or an external transcription API for real recognition.
 */
export class PlaceholderTranscriptionProvider implements TranscribeProvider {
  name = 'local-placeholder';
  version = 'placeholder-dsp-v1';
  voiceEngine: VoiceEngine;
  ffmpegPath: string | null;

  constructor(voiceEngine: VoiceEngine, ffmpegPath: string | null) {
    this.voiceEngine = voiceEngine;
    this.ffmpegPath = ffmpegPath;
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    input.onProgress?.(10);
    const decoded = await decodeAudioFile(input.audioPath, input.filename, { ffmpegPath: this.ffmpegPath ?? undefined });
    input.onProgress?.(45);
    const analysis = await this.voiceEngine.analyze(decoded.samples, decoded.sampleRate);
    input.onProgress?.(80);
    const placeholderText = '［占位转写：未识别语音内容；当前为本地占位引擎，请配置 whisper.cpp 模型或独立转写 API 获取真实文字］';
    let segments = analysis.segments.map((s) => ({
      startMs: s.startMs,
      endMs: s.endMs,
      speakerKey: s.speakerKey,
      text: placeholderText,
      solo: s.solo,
    }));
    if (segments.length === 0) {
      segments = [{ startMs: 0, endMs: decoded.durationMs, speakerKey: 'P1', text: placeholderText, solo: true }];
    }
    input.onProgress?.(95);
    return {
      segments,
      engine: 'placeholder-local',
      modelVersion: `${this.voiceEngine.version}+no-asr`,
      durationMs: decoded.durationMs,
    };
  }
}
