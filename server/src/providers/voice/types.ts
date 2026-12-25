export interface VoiceAnalysisSegment {
  startMs: number;
  endMs: number;
  speakerKey: string;
  solo: boolean;
  embedding: Float32Array;
}

export interface VoiceAnalysis {
  durationMs: number;
  segments: VoiceAnalysisSegment[];
  speakerCount: number;
  speakerEmbeddings: Record<string, Float32Array>;
  /** Full-utterance embedding when the engine provides one (used for voiceprint enrollment). */
  wholeEmbedding?: Float32Array;
}

export interface SampleCheckResult {
  ok: boolean;
  issues: string[];
  durationMs: number;
  embedding: Float32Array | null;
}

export interface VoiceEngine {
  name: string;
  version: string;
  /** Set when the configured engine could not be loaded and the engine fell back to another implementation. */
  fallbackReason?: string;
  analyze(samples: Float32Array, sampleRate: number): VoiceAnalysis | Promise<VoiceAnalysis>;
  checkSample(
    samples: Float32Array,
    sampleRate: number,
    opts: { minMs: number; maxMs: number },
  ): SampleCheckResult | Promise<SampleCheckResult>;
  compare(a: Float32Array, b: Float32Array): number;
  /** Optional single-utterance embedding used to match diarized speakers against registered voiceprints. */
  embed?(samples: Float32Array, sampleRate: number): Float32Array | Promise<Float32Array>;
}
