export interface RawTranscriptSegment {
  startMs: number;
  endMs: number;
  speakerKey: string;
  text: string;
  solo?: boolean;
}

export interface TranscribeInput {
  audioPath: string;
  filename: string;
  language?: string;
  onProgress?: (progress: number) => void;
}

export interface TranscribeResult {
  segments: RawTranscriptSegment[];
  engine: string;
  modelVersion: string;
  durationMs: number;
}

export interface TranscribeProvider {
  name: string;
  version: string;
  transcribe(input: TranscribeInput): Promise<TranscribeResult>;
}
