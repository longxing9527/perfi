export interface MeetingRow {
  id: string;
  title: string;
  started_at: string;
  team_id: string | null;
  series_id: string | null;
  organizer_id: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface AgendaRow {
  id: string;
  meeting_id: string;
  position: number;
  title: string;
  content: string;
  created_at: string;
}

export interface MaterialRow {
  id: string;
  meeting_id: string;
  kind: 'text' | 'audio';
  original_filename: string;
  stored_path: string;
  mime_type: string;
  size_bytes: number;
  uploader_id: string;
  status: string;
  error_message: string | null;
  progress: number;
  engine: string | null;
  provider: string | null;
  duration_ms: number | null;
  created_at: string;
  updated_at: string;
}

export interface SegmentRow {
  id: string;
  material_id: string;
  meeting_id: string;
  seq: number;
  start_ms: number;
  end_ms: number;
  speaker_key: string;
  speaker_label: string;
  assigned_user_id: string | null;
  suggested_user_id: string | null;
  display_name: string | null;
  match_status: string;
  match_confidence: number | null;
  solo: number;
  text: string;
  original_text: string | null;
  created_at: string;
  updated_at: string;
}

export interface ExtractionRunRow {
  id: string;
  meeting_id: string;
  material_id: string;
  status: string;
  provider: string | null;
  error_message: string | null;
  attempts: number;
  created_at: string;
  finished_at: string | null;
}

export interface MeetingMinutesRow {
  meeting_id: string;
  request_id: string;
  status: 'pending' | 'running' | 'ready' | 'failed';
  title: string;
  content_json: string;
  markdown: string;
  template_text: string;
  template_id: string;
  doc_json: string;
  review_status: 'draft' | 'confirmed';
  quality_json: string;
  revised_docx: Uint8Array | null;
  revised_filename: string;
  revised_text: string;
  provider: string;
  model_version: string;
  edited: number;
  version: number;
  error_message: string | null;
  attempts: number;
  created_at: string;
  updated_at: string;
}

export interface MinutesTemplateRow {
  id: string;
  series_id: string | null;
  name: string;
  description: string;
  is_default: number;
  is_builtin: number;
  is_general: number;
  enabled: number;
  group_by: string;
  spec_json: string;
  layout_json: string;
  prompt_text: string;
  master_filename: string;
  master_docx: Uint8Array | null;
  master_meta_json: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface CandidateRow {
  id: string;
  meeting_id: string;
  material_id: string | null;
  seq: number;
  title: string;
  requirement: string;
  owner_user_id: string | null;
  owner_raw: string | null;
  owner_ambiguous: number;
  owner_note: string | null;
  owner_warning: string | null;
  due_date: string | null;
  due_raw: string | null;
  due_relative: number;
  acceptance_criteria: string;
  field_sources: string;
  source_quotes: string;
  status: 'draft' | 'published' | 'discarded';
  public_summary: string;
  published_item_id: string | null;
  published_at: string | null;
  published_by: string | null;
  merged_into: string | null;
  created_at: string;
  updated_at: string;
}

export interface ItemRow {
  id: string;
  title: string;
  requirement: string;
  owner_id: string;
  organizer_id: string;
  reviewer_id: string | null;
  original_due_date: string;
  due_date: string;
  acceptance_criteria: string;
  status: 'in_progress' | 'pending_acceptance' | 'pending_review' | 'done' | 'revoked';
  blocked: number;
  blocked_note: string | null;
  source_meeting_id: string | null;
  source_candidate_id: string | null;
  origin_excerpt: string;
  public_summary: string;
  public_summary_updated_at: string | null;
  progress_confirmed_at: string | null;
  closed_at: string | null;
  close_reason: string | null;
  reopen_count: number;
  cycle: number;
  latest_submission_id: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface ItemEventRow {
  id: string;
  item_id: string;
  actor_id: string | null;
  type: string;
  payload: string;
  reason: string | null;
  created_at: string;
}

export interface ExtensionRow {
  id: string;
  item_id: string;
  requested_by: string;
  new_due_date: string;
  reason: string;
  status: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  created_at: string;
}

export interface SubmissionRow {
  id: string;
  item_id: string;
  version: number;
  submitted_by: string;
  submitted_at: string;
  note: string;
  is_late: number;
  criteria_snapshot: string;
  status: string;
  model_version: string | null;
  ai_result: string | null;
  review_result: string | null;
  ai_attempts: number;
  decided_at: string | null;
  decided_by: string | null;
  is_latest: number;
  created_at: string;
  updated_at: string;
}

export interface EvidenceRow {
  id: string;
  submission_id: string;
  kind: 'text' | 'file';
  text_content: string;
  original_filename: string | null;
  stored_path: string | null;
  mime_type: string | null;
  size_bytes: number | null;
  extractable: number;
  extract_error: string | null;
  created_at: string;
}

export interface FeedbackRow {
  id: string;
  item_id: string;
  meeting_id: string | null;
  author_id: string;
  content: string;
  suggested_summary: string;
  status: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  created_at: string;
}

export interface PublicSummaryRow {
  id: string;
  item_id: string;
  version: number;
  summary: string;
  progress_confirmed_at: string;
  approved_by: string;
  created_at: string;
}

export interface RefRow {
  id: string;
  meeting_id: string;
  item_id: string;
  summary_id: string | null;
  summary_snapshot: string;
  progress_confirmed_at: string | null;
  added_by: string;
  created_at: string;
}

export interface JobRow {
  id: string;
  type: string;
  payload: string;
  dedupe_key: string | null;
  status: string;
  attempts: number;
  max_attempts: number;
  run_after: string;
  locked_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface VoiceEnrollmentRow {
  id: string;
  user_id: string;
  mode: string;
  status: string;
  consent_version: string;
  consent_at: string;
  samples: string;
  checks: string | null;
  reject_reason: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface VoiceTemplateRow {
  id: string;
  user_id: string;
  engine: string;
  model_version: string;
  feature_enc: Buffer;
  feature_dim: number;
  source: string;
  enrollment_id: string | null;
  status: string;
  consent_at: string;
  consent_version: string;
  created_at: string;
  revoked_at: string | null;
}
