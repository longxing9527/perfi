export interface PersonRef {
  id: string;
  displayName: string;
  username?: string;
}

export interface SourceSegment {
  id: string;
  seq: number;
  startMs: number;
  endMs: number;
  speakerKey: string;
  speakerLabel: string;
  displayName: string | null;
  assignedUserId: string | null;
  text: string;
}

export interface ExtractInput {
  meetingTitle: string;
  meetingDate: string;
  timezone: string;
  members: PersonRef[];
  segments: SourceSegment[];
}

export type FieldOrigin = 'original' | 'ai' | 'manual';

export interface FieldSource {
  origin: FieldOrigin;
  quote?: string;
  note?: string;
  segmentSeq?: number;
}

export interface ExtractedCandidate {
  title: string;
  requirement: string;
  ownerName: string | null;
  ownerAmbiguous?: boolean;
  ownerNote?: string;
  ownerWarning?: string;
  dueDate: string | null;
  dueRaw?: string | null;
  dueRelative?: boolean;
  acceptanceCriteria: string[];
  publicSummary: string;
  sourceQuotes: { quote: string; segmentSeq?: number }[];
  fieldSources: Record<string, FieldSource>;
}

export interface VerifyEvidenceDoc {
  id: string;
  name: string;
  kind: 'note' | 'file';
  text: string;
  readable: boolean;
}

export interface VerifyInput {
  itemTitle: string;
  requirement: string;
  criteria: string[];
  submissionNote: string;
  evidenceDocs: VerifyEvidenceDoc[];
}

export interface CriterionEvidence {
  source: string;
  quote: string;
}

export interface CriterionResult {
  criterion: string;
  met: boolean;
  evidence: CriterionEvidence[];
  doubts?: string[];
}

export interface VerifyResult {
  criteria: CriterionResult[];
  decision: 'pass' | 'review';
  doubts: string[];
  summary: string;
}

export interface SummarizeInput {
  itemTitle: string;
  requirement: string;
  status: string;
  dueDate: string;
  events: { type: string; text: string; at: string }[];
  previousSummary: string;
}

export interface MinutesDecisionHint {
  title: string;
  requirement: string;
  ownerName: string | null;
  dueDate: string | null;
  acceptanceCriteria: string[];
  segmentSeqs: number[];
}

export interface GenerateMinutesInput {
  meetingTitle: string;
  meetingDate: string;
  timezone: string;
  orgName: string;
  organizerName: string;
  participants: string[];
  agendas: { title: string; content: string }[];
  templateText: string;
  segments: SourceSegment[];
  decisionsHint: MinutesDecisionHint[];
}

export interface GeneratedMinutesTopic {
  heading: string;
  summary: string;
  keyPoints: string[];
  segmentSeqs: number[];
}

export interface GeneratedMinutesDraft {
  title?: string;
  location?: string;
  host?: string;
  recorder?: string;
  overview: string;
  topics: GeneratedMinutesTopic[];
  decisions?: MinutesDecisionHint[];
  otherNotes: string[];
}

export interface TextProvider {
  name: string;
  version: string;
  extract(input: ExtractInput): Promise<ExtractedCandidate[]>;
  verify(input: VerifyInput): Promise<VerifyResult>;
  summarize(input: SummarizeInput): Promise<string>;
  generateMinutes(input: GenerateMinutesInput): Promise<GeneratedMinutesDraft>;
  testConnection(): Promise<{ ok: boolean; message: string }>;
}
