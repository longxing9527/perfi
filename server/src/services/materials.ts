import fs from 'node:fs';
import path from 'node:path';
import type { Core } from '../core.ts';
import { parseWav } from '../lib/audio.ts';
import { BadFileError } from '../lib/fileerrors.ts';
import {
  extractMinutesSync,
  isSupportedMinutes,
  mimeFor,
  validateAudioFile,
  validateMinutesFile,
} from '../lib/docparse.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import { safeJoin } from '../lib/http.ts';
import { newId } from '../lib/ids.ts';
import { nowIso } from '../lib/time.ts';
import { requireMeetingAccess } from './access.ts';
import type { SessionUser } from './directory.ts';
import type { MaterialRow, MeetingRow, SegmentRow } from './rows.ts';

export interface UploadFileInput {
  filename: string;
  mimeType: string;
  data: Buffer;
}

export class MaterialsService {
  core: Core;

  constructor(core: Core) {
    this.core = core;
  }

  absPath(relPath: string): string {
    return safeJoin(this.core.config.dataDir, relPath);
  }

  storeFile(subdir: string, filename: string, data: Buffer): string {
    const ext = path.extname(filename).toLowerCase().replace(/[^.a-z0-9]/g, '') || '.bin';
    const uploadsRoot = path.join(this.core.config.dataDir, 'uploads', subdir);
    fs.mkdirSync(uploadsRoot, { recursive: true });
    const name = `${newId('f')}${ext}`;
    fs.writeFileSync(path.join(uploadsRoot, name), data);
    return path.posix.join('uploads', subdir, name);
  }

  deleteStored(relPath: string): void {
    try {
      const abs = this.absPath(relPath);
      if (fs.existsSync(abs)) fs.unlinkSync(abs);
    } catch {
      // ignore cleanup errors
    }
  }

  createTextMaterial(user: SessionUser, meetingId: string, file: UploadFileInput): MaterialRow {
    const meeting = this.requireOrganizer(user, meetingId);
    try {
      validateMinutesFile(file.filename, file.data);
    } catch (e) {
      if (e instanceof BadFileError) throw badRequest(e.message, 'invalid_file');
      throw e;
    }
    if (!isSupportedMinutes(file.filename)) throw badRequest('纪要仅支持 TXT 或 DOCX 文件');
    let extracted: { text: string; paragraphs: string[] };
    try {
      extracted = extractMinutesSync(file.filename, file.data);
    } catch (e) {
      if (e instanceof BadFileError) throw badRequest(e.message, 'parse_failed');
      throw e;
    }
    const paragraphs = extracted.paragraphs;
    if (paragraphs.length === 0) throw badRequest('文件中没有可提取的文字', 'parse_failed');
    const storedPath = this.storeFile('materials', file.filename, file.data);
    const id = newId('mat');
    const now = nowIso(this.core.now());
    this.core.db.tx(() => {
      this.core.db.run(
        `INSERT INTO materials(id, meeting_id, kind, original_filename, stored_path, mime_type, size_bytes, uploader_id, status, progress, engine, provider, created_at, updated_at)
         VALUES(?, ?, 'text', ?, ?, ?, ?, ?, 'ready', 100, 'text', 'text', ?, ?)`,
        id,
        meetingId,
        file.filename,
        storedPath,
        file.mimeType || mimeFor(file.filename),
        file.data.length,
        user.id,
        now,
        now,
      );
      let seq = 0;
      for (const p of paragraphs) {
        this.core.db.run(
          `INSERT INTO transcript_segments(id, material_id, meeting_id, seq, start_ms, end_ms, speaker_key, speaker_label, match_status, solo, text, created_at, updated_at)
           VALUES(?, ?, ?, ?, 0, 0, 'minutes', '纪要', 'unmatched', 1, ?, ?, ?)`,
          newId('seg'),
          id,
          meetingId,
          ++seq,
          p.slice(0, 8000),
          now,
          now,
        );
      }
    });
    void meeting;
    this.core.audit(user.id, 'material.text_upload', 'meeting', meetingId, { materialId: id, filename: file.filename, paragraphs: paragraphs.length });
    this.core.extraction.enqueueExtraction(meetingId, id);
    return this.getMaterial(id);
  }

  createAudioMaterial(user: SessionUser, meetingId: string, file: UploadFileInput): MaterialRow {
    this.requireOrganizer(user, meetingId);
    try {
      validateAudioFile(file.filename, file.data);
    } catch (e) {
      if (e instanceof BadFileError) throw badRequest(e.message, 'invalid_file');
      throw e;
    }
    let durationMs: number | null = null;
    if (file.filename.toLowerCase().endsWith('.wav')) {
      try {
        durationMs = parseWav(file.data).durationMs;
      } catch {
        durationMs = null;
      }
    }
    const storedPath = this.storeFile('materials', file.filename, file.data);
    const id = newId('mat');
    const now = nowIso(this.core.now());
    const provider = this.core.settings.getTranscription().provider;
    this.core.db.tx(() => {
      this.core.db.run(
        `INSERT INTO materials(id, meeting_id, kind, original_filename, stored_path, mime_type, size_bytes, uploader_id, status, progress, provider, duration_ms, created_at, updated_at)
         VALUES(?, ?, 'audio', ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
        id,
        meetingId,
        file.filename,
        storedPath,
        file.mimeType || mimeFor(file.filename),
        file.data.length,
        user.id,
        provider,
        durationMs,
        now,
        now,
      );
    });
    this.core.audit(user.id, 'material.audio_upload', 'meeting', meetingId, { materialId: id, filename: file.filename, provider });
    this.core.jobs.enqueue(
      'transcribe',
      { materialId: id, provider },
      { dedupeKey: `transcribe:${id}:${newId('a')}`, maxAttempts: this.core.config.transcribeMaxAttempts },
    );
    return this.getMaterial(id);
  }

  getMaterial(materialId: string): MaterialRow {
    const mat = this.core.db.get<MaterialRow>('SELECT * FROM materials WHERE id = ?', materialId);
    if (!mat) throw notFound('资料不存在');
    return mat;
  }

  retryTranscription(user: SessionUser, materialId: string): MaterialRow {
    const mat = this.getMaterial(materialId);
    this.requireOrganizer(user, mat.meeting_id);
    if (mat.kind !== 'audio') throw badRequest('只有录音资料需要转写');
    if (['pending', 'processing', 'retrying'].includes(mat.status)) throw conflict('转写任务正在进行中', 'in_progress');
    const provider = this.core.settings.getTranscription().provider;
    const now = nowIso(this.core.now());
    this.core.db.run(
      "UPDATE materials SET status = 'pending', progress = 0, error_message = NULL, provider = ?, updated_at = ? WHERE id = ?",
      provider,
      now,
      materialId,
    );
    this.core.jobs.enqueue(
      'transcribe',
      { materialId, provider },
      { dedupeKey: `transcribe:${materialId}:${newId('a')}`, maxAttempts: this.core.config.transcribeMaxAttempts },
    );
    this.core.audit(user.id, 'material.retranscribe', 'material', materialId, { provider });
    return this.getMaterial(materialId);
  }

  replaceSegments(materialId: string, rows: { startMs: number; endMs: number; speakerKey: string; speakerLabel?: string; text: string; solo?: boolean }[]): void {
    const mat = this.getMaterial(materialId);
    const now = nowIso(this.core.now());
    this.core.db.tx(() => {
      this.core.db.run('DELETE FROM transcript_segments WHERE material_id = ?', materialId);
      const keyLabels = new Map<string, string>();
      let idx = 0;
      for (const r of rows) {
        if (!r.text.trim()) continue;
        idx += 1;
        let label = r.speakerLabel;
        if (!label) {
          if (!keyLabels.has(r.speakerKey)) {
            const n = keyLabels.size + 1;
            keyLabels.set(r.speakerKey, `发言人${n}`);
          }
          label = keyLabels.get(r.speakerKey)!;
        }
        this.core.db.run(
          `INSERT INTO transcript_segments(id, material_id, meeting_id, seq, start_ms, end_ms, speaker_key, speaker_label, match_status, solo, text, created_at, updated_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          newId('seg'),
          materialId,
          mat.meeting_id,
          idx,
          Math.max(0, Math.round(r.startMs)),
          Math.max(0, Math.round(r.endMs)),
          r.speakerKey || 'S1',
          label,
          r.solo === false ? 'overlap' : 'unmatched',
          r.solo === false ? 0 : 1,
          r.text.trim(),
          now,
          now,
        );
      }
    });
  }

  renameSegment(user: SessionUser, segmentId: string, input: { userId?: string | null; displayName?: string | null; clear?: boolean }): Record<string, unknown> {
    const seg = this.requireSegment(segmentId);
    this.requireOrganizer(user, seg.meeting_id);
    const mat = this.getMaterial(seg.material_id);
    if (mat.kind !== 'audio') throw badRequest('文字纪要的段落不支持发言人改名');
    const now = nowIso(this.core.now());
    if (input.clear) {
      this.core.db.run(
        "UPDATE transcript_segments SET assigned_user_id = NULL, display_name = NULL, match_status = 'unmatched', updated_at = ? WHERE id = ?",
        now,
        segmentId,
      );
    } else if (input.userId) {
      const u = this.core.db.get<{ id: string; display_name: string; active: number }>('SELECT id, display_name, active FROM users WHERE id = ?', input.userId);
      if (!u) throw badRequest('成员不存在');
      this.core.db.run(
        "UPDATE transcript_segments SET assigned_user_id = ?, suggested_user_id = NULL, display_name = ?, match_status = 'manual', solo = 1, updated_at = ? WHERE id = ?",
        u.id,
        u.display_name,
        now,
        segmentId,
      );
    } else if (input.displayName && input.displayName.trim()) {
      this.core.db.run(
        "UPDATE transcript_segments SET assigned_user_id = NULL, suggested_user_id = NULL, display_name = ?, match_status = 'manual', solo = 1, updated_at = ? WHERE id = ?",
        input.displayName.trim().slice(0, 40),
        now,
        segmentId,
      );
    } else {
      throw badRequest('请提供要改名的成员或姓名，或选择清除标注');
    }
    const affected = this.core.extraction.recheckDraftCandidatesAfterSegmentChange([segmentId]);
    this.core.audit(user.id, 'segment.rename', 'segment', segmentId, { userId: input.userId ?? null });
    return { segment: this.segmentView(this.requireSegment(segmentId)), affectedCandidates: affected };
  }

  batchRename(user: SessionUser, meetingId: string, input: { speakerKey: string; materialId?: string; userId?: string; displayName?: string; clear?: boolean }): Record<string, unknown> {
    this.requireOrganizer(user, meetingId);
    if (!input.speakerKey) throw badRequest('请指定要改名的发言人');
    const segs = input.materialId
      ? this.core.db.all<SegmentRow>('SELECT * FROM transcript_segments WHERE meeting_id = ? AND material_id = ? AND speaker_key = ?', meetingId, input.materialId, input.speakerKey)
      : this.core.db.all<SegmentRow>('SELECT * FROM transcript_segments WHERE meeting_id = ? AND speaker_key = ?', meetingId, input.speakerKey);
    if (segs.length === 0) throw notFound('未找到对应的发言人片段');
    const now = nowIso(this.core.now());
    let userId: string | null = null;
    let displayName: string | null = null;
    let status = 'unmatched';
    if (input.clear) {
      status = 'unmatched';
    } else if (input.userId) {
      const u = this.core.db.get<{ id: string; display_name: string }>('SELECT id, display_name FROM users WHERE id = ?', input.userId);
      if (!u) throw badRequest('成员不存在');
      userId = u.id;
      displayName = u.display_name;
      status = 'manual';
    } else if (input.displayName && input.displayName.trim()) {
      displayName = input.displayName.trim().slice(0, 40);
      status = 'manual';
    } else {
      throw badRequest('请提供要改名的成员或姓名，或选择清除标注');
    }
    const ids = segs.map((s) => s.id);
    this.core.db.tx(() => {
      for (const id of ids) {
        this.core.db.run(
          'UPDATE transcript_segments SET assigned_user_id = ?, suggested_user_id = NULL, display_name = ?, match_status = ?, solo = CASE WHEN ? THEN solo ELSE 1 END, updated_at = ? WHERE id = ?',
          input.clear ? null : userId,
          displayName,
          status,
          status === 'manual' ? 1 : 0,
          now,
          id,
        );
      }
    });
    const affected = this.core.extraction.recheckDraftCandidatesAfterSegmentChange(ids);
    this.core.audit(user.id, 'segment.batch_rename', 'meeting', meetingId, { speakerKey: input.speakerKey, count: ids.length });
    return { updated: ids.length, affectedCandidates: affected };
  }

  splitSegment(user: SessionUser, segmentId: string, input: { atMs?: number; ratio?: number; textOffset?: number }): Record<string, unknown> {
    const seg = this.requireSegment(segmentId);
    this.requireOrganizer(user, seg.meeting_id);
    const mat = this.getMaterial(seg.material_id);
    if (mat.kind !== 'audio') throw badRequest('仅录音转写片段支持拆分');
    const duration = seg.end_ms - seg.start_ms;
    if (duration < 200) throw badRequest('片段过短，无法拆分');
    let atMs: number;
    if (typeof input.atMs === 'number' && Number.isFinite(input.atMs)) {
      atMs = Math.round(input.atMs);
    } else if (typeof input.ratio === 'number' && input.ratio > 0 && input.ratio < 1) {
      atMs = Math.round(seg.start_ms + duration * input.ratio);
    } else {
      atMs = Math.round(seg.start_ms + duration / 2);
    }
    if (atMs <= seg.start_ms + 50 || atMs >= seg.end_ms - 50) throw badRequest('拆分时间点必须在片段中间');
    const text = seg.text;
    let cut: number;
    if (typeof input.textOffset === 'number' && input.textOffset > 0 && input.textOffset < text.length) cut = Math.floor(input.textOffset);
    else cut = Math.max(1, Math.round(text.length * ((atMs - seg.start_ms) / duration)));
    if (text.length < 2 || cut <= 0 || cut >= text.length) throw badRequest('片段文本过短，无法拆分');
    const leftText = text.slice(0, cut);
    const rightText = text.slice(cut);
    const now = nowIso(this.core.now());
    const newSegId = newId('seg');
    this.core.db.tx(() => {
      this.core.db.run('UPDATE transcript_segments SET seq = seq + 1 WHERE material_id = ? AND seq > ?', seg.material_id, seg.seq);
      this.core.db.run('UPDATE transcript_segments SET end_ms = ?, text = ?, original_text = NULL, updated_at = ? WHERE id = ?', atMs, leftText, now, seg.id);
      this.core.db.run(
        `INSERT INTO transcript_segments(id, material_id, meeting_id, seq, start_ms, end_ms, speaker_key, speaker_label, assigned_user_id, suggested_user_id, display_name, match_status, match_confidence, solo, text, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        newSegId,
        seg.material_id,
        seg.meeting_id,
        seg.seq + 1,
        atMs,
        seg.end_ms,
        seg.speaker_key,
        seg.speaker_label,
        seg.assigned_user_id,
        seg.suggested_user_id,
        seg.display_name,
        seg.match_status,
        seg.match_confidence,
        seg.solo,
        rightText,
        now,
        now,
      );
    });
    const affected = this.core.extraction.recheckDraftCandidatesAfterSegmentChange([seg.id, newSegId]);
    this.core.audit(user.id, 'segment.split', 'segment', seg.id, { atMs });
    return { original: this.segmentView(this.requireSegment(seg.id)), created: this.segmentView(this.requireSegment(newSegId)), affectedCandidates: affected };
  }

  updateSegmentText(user: SessionUser, segmentId: string, input: { text?: unknown }): Record<string, unknown> {
    const seg = this.requireSegment(segmentId);
    this.requireOrganizer(user, seg.meeting_id);
    if (typeof input?.text !== 'string') throw badRequest('请提供要保存的片段文字');
    const text = input.text.replace(/\r\n/g, '\n').trim();
    if (!text) throw badRequest('片段文字不能为空');
    if (text.length > 10000) throw badRequest('片段文字不能超过 10000 个字符');
    const now = nowIso(this.core.now());
    if (text !== seg.text) {
      // Keep the very first ASR text so the organizer can compare or restore it.
      const firstOriginal = seg.original_text != null ? seg.original_text : seg.text;
      const storedOriginal = text === firstOriginal ? null : firstOriginal;
      this.core.db.run(
        'UPDATE transcript_segments SET text = ?, original_text = ?, updated_at = ? WHERE id = ?',
        text,
        storedOriginal,
        now,
        segmentId,
      );
      this.core.audit(user.id, 'segment.edit_text', 'segment', segmentId, {
        meetingId: seg.meeting_id,
        materialId: seg.material_id,
        prevLength: seg.text.length,
        nextLength: text.length,
      });
    }
    return { segment: this.segmentView(this.requireSegment(segmentId)) };
  }

  segmentView(s: SegmentRow): Record<string, unknown> {
    const user = s.suggested_user_id ? this.core.db.get<{ display_name: string }>('SELECT display_name FROM users WHERE id = ?', s.suggested_user_id) : undefined;
    return {
      id: s.id,
      materialId: s.material_id,
      meetingId: s.meeting_id,
      seq: s.seq,
      startMs: s.start_ms,
      endMs: s.end_ms,
      speakerKey: s.speaker_key,
      speakerLabel: s.speaker_label,
      assignedUserId: s.assigned_user_id,
      suggestedUserId: s.suggested_user_id,
      suggestedName: user?.display_name ?? null,
      displayName: s.display_name,
      matchStatus: s.match_status,
      matchConfidence: s.match_confidence,
      solo: Boolean(s.solo),
      text: s.text,
      originalText: s.original_text ?? null,
      textEdited: Boolean(s.original_text != null && s.original_text !== s.text),
    };
  }

  requireSegment(segmentId: string): SegmentRow {
    const seg = this.core.db.get<SegmentRow>('SELECT * FROM transcript_segments WHERE id = ?', segmentId);
    if (!seg) throw notFound('转写片段不存在');
    return seg;
  }

  private requireOrganizer(user: SessionUser, meetingId: string): MeetingRow {
    return requireMeetingAccess(this.core, user, meetingId, { organizerOnly: true });
  }

  listSegmentsForMaterial(materialId: string): SegmentRow[] {
    return this.core.db.all<SegmentRow>('SELECT * FROM transcript_segments WHERE material_id = ? ORDER BY seq ASC, start_ms ASC', materialId);
  }
}

