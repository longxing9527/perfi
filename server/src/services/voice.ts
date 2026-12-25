import fs from 'node:fs';
import path from 'node:path';
import type { Core } from '../core.ts';
import { parseJson } from '../db/database.ts';
import { cropAudioToWav, decodeAudioFile } from '../lib/audio.ts';
import { isSupportedVoiceSample } from '../lib/docparse.ts';
import { ProviderError, badRequest, conflict, forbidden, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { nowIso } from '../lib/time.ts';
import { createVoiceEngine, meanEmbedding, cosineSimilarity } from '../providers/voice/index.ts';
import type { VoiceAnalysis, VoiceEngine } from '../providers/voice/types.ts';
import { canAccessMeeting } from './access.ts';
import type { SessionUser } from './directory.ts';
import type { MaterialRow, MeetingRow, SegmentRow, VoiceEnrollmentRow, VoiceTemplateRow } from './rows.ts';

export const CONSENT_VERSION = 'v1';

interface SampleMeta {
  id: string;
  filename: string;
  storedPath: string;
  mimeType: string;
  sizeBytes: number;
  addedAt: string;
  sourceSegmentId?: string;
  meetingId?: string;
  startMs?: number;
  endMs?: number;
  durationMs?: number;
}

export class VoiceService {
  core: Core;

  constructor(core: Core) {
    this.core = core;
  }

  private engine(): VoiceEngine {
    return createVoiceEngine(this.core);
  }

  getConsent(userId: string): { version: string; consentedAt: string } | null {
    const row = this.core.db.get<{ version: string; consented_at: string }>('SELECT version, consented_at FROM voice_consents WHERE user_id = ?', userId);
    return row ? { version: row.version, consentedAt: row.consented_at } : null;
  }

  recordConsent(userId: string, version = CONSENT_VERSION): { version: string; consentedAt: string } {
    const now = nowIso(this.core.now());
    this.core.db.run(
      'INSERT INTO voice_consents(user_id, version, consented_at) VALUES(?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET version = excluded.version, consented_at = excluded.consented_at WHERE voice_consents.version <> excluded.version',
      userId,
      version,
      now,
    );
    const cur = this.getConsent(userId)!;
    this.core.audit(userId, 'voice.consent', 'user', userId, { version });
    return cur;
  }

  enrollmentView(row: VoiceEnrollmentRow): Record<string, unknown> {
    const samples = parseJson<SampleMeta[]>(row.samples, []).map((s) => ({
      id: s.id,
      filename: s.filename,
      sizeBytes: s.sizeBytes,
      addedAt: s.addedAt,
      sourceSegmentId: s.sourceSegmentId ?? null,
      durationMs: s.durationMs ?? null,
    }));
    const checks = parseJson<unknown[] | null>(row.checks, null);
    return {
      id: row.id,
      userId: row.user_id,
      mode: row.mode,
      status: row.status,
      consentVersion: row.consent_version,
      consentAt: row.consent_at,
      samples,
      checks,
      rejectReason: row.reject_reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
    };
  }

  getActiveTemplate(userId: string): VoiceTemplateRow | undefined {
    return this.core.db.get<VoiceTemplateRow>("SELECT * FROM voiceprint_templates WHERE user_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1", userId);
  }

  listEnrollments(userId: string, limit = 8): VoiceEnrollmentRow[] {
    return this.core.db.all<VoiceEnrollmentRow>('SELECT * FROM voice_enrollments WHERE user_id = ? ORDER BY created_at DESC LIMIT ?', userId, limit);
  }

  eligibleHistorySegments(user: SessionUser): Record<string, unknown>[] {
    const settings = this.core.settings.getVoice();
    const rows = this.core.db.all<SegmentRow & { meeting_title: string; material_filename: string; material_stored_path: string }>(
      `SELECT s.*, m.title AS meeting_title, mat.original_filename AS material_filename, mat.stored_path AS material_stored_path
       FROM transcript_segments s
       JOIN materials mat ON mat.id = s.material_id AND mat.kind = 'audio' AND mat.status = 'ready'
       JOIN meetings m ON m.id = s.meeting_id
       WHERE s.assigned_user_id = ? AND s.solo = 1
         AND (m.organizer_id = ? OR EXISTS (SELECT 1 FROM meeting_participants p WHERE p.meeting_id = m.id AND p.user_id = ?))
       ORDER BY s.created_at DESC LIMIT 60`,
      user.id,
      user.id,
      user.id,
    );
    const out: Record<string, unknown>[] = [];
    for (const r of rows) {
      const dur = r.end_ms - r.start_ms;
      if (dur < 500 || dur > settings.uploadSampleMaxMs) continue;
      out.push({
        segmentId: r.id,
        meetingId: r.meeting_id,
        meetingTitle: r.meeting_title,
        materialId: r.material_id,
        materialFilename: r.material_filename,
        startMs: r.start_ms,
        endMs: r.end_ms,
        durationMs: dur,
        text: r.text,
        createdAt: r.created_at,
      });
    }
    return out;
  }

  myVoiceprint(user: SessionUser): Record<string, unknown> {
    const consent = this.getConsent(user.id);
    const active = this.getActiveTemplate(user.id);
    const enrollments = this.listEnrollments(user.id);
    const engine = this.engine();
    return {
      consent,
      activeTemplate: active
        ? {
            id: active.id,
            engine: active.engine,
            modelVersion: active.model_version,
            source: active.source,
            consentVersion: active.consent_version,
            consentAt: active.consent_at,
            createdAt: active.created_at,
            engineCompatible: active.engine === engine.name && active.model_version === engine.version,
          }
        : null,
      enrollments: enrollments.map((e) => this.enrollmentView(e)),
      eligibleHistorySegments: this.eligibleHistorySegments(user),
      engine: {
        name: engine.name,
        version: engine.version,
        fallbackReason: engine.fallbackReason ?? null,
      },
      policy: {
        purpose: '用于在会议录音转写中区分发言人，并在你本人已登记的参会会议上将声音与你的姓名匹配，减少人工校对。',
        storage: '声纹特征仅在本机生成并以加密形式保存在本机数据库中，关联你的成员身份与引擎版本；不会发送给文本模型或转写服务。',
        deletion: '你可以随时撤销并删除声纹模板，撤销后将停止后续匹配；登记专用录音在特征生成后立即删除，历史会议原件仍遵循原会议权限与保留规则。',
        consent: '必须经你本人主动同意方可登记；邀请、组织者标注姓名或会议改名都不会自动建立跨会议声纹档案。',
      },
      thresholds: {
        matchThreshold: this.core.settings.getVoice().matchThreshold,
        uncertainThreshold: this.core.settings.getVoice().uncertainThreshold,
      },
    };
  }

  startEnrollment(user: SessionUser, input: { mode: 'mic' | 'upload' | 'history'; consent: boolean }): Record<string, unknown> {
    if (!['mic', 'upload', 'history'].includes(input.mode)) throw badRequest('登记方式无效');
    if (input.consent !== true) throw badRequest('请先阅读并明确同意声纹登记说明', 'consent_required');
    this.recordConsent(user.id);
    const consent = this.getConsent(user.id)!;
    const id = newId('ve');
    const now = nowIso(this.core.now());
    this.core.db.run(
      "INSERT INTO voice_enrollments(id, user_id, mode, status, consent_version, consent_at, samples, created_at, updated_at) VALUES(?, ?, ?, 'draft', ?, ?, '[]', ?, ?)",
      id,
      user.id,
      input.mode,
      consent.version,
      consent.consentedAt,
      now,
      now,
    );
    return this.enrollmentView(this.requireOwnEnrollment(user, id));
  }

  requireOwnEnrollment(user: SessionUser, enrollmentId: string): VoiceEnrollmentRow {
    const row = this.core.db.get<VoiceEnrollmentRow>('SELECT * FROM voice_enrollments WHERE id = ?', enrollmentId);
    if (!row) throw notFound('登记任务不存在');
    if (row.user_id !== user.id) throw forbidden('只能操作本人的声纹登记任务');
    return row;
  }

  private samplesDir(enrollmentId: string): string {
    return path.join(this.core.config.dataDir, 'uploads', 'voice', enrollmentId);
  }

  private updateSamples(enrollmentId: string, samples: SampleMeta[]): void {
    this.core.db.run('UPDATE voice_enrollments SET samples = ?, updated_at = ? WHERE id = ?', JSON.stringify(samples), nowIso(this.core.now()), enrollmentId);
  }

  addSample(user: SessionUser, enrollmentId: string, file: { filename: string; mimeType: string; data: Buffer }): Record<string, unknown> {
    const row = this.requireOwnEnrollment(user, enrollmentId);
    if (row.status !== 'draft') throw conflict('登记任务已提交或已结束，不能继续添加录音', 'not_draft');
    if (row.mode === 'history') throw badRequest('历史片段登记请从历史单人片段中选择');
    if (!isSupportedVoiceSample(file.filename)) throw badRequest('不支持的音频格式，请使用 WAV、MP3、WebM 等常见音频');
    if (file.data.length > this.core.config.maxUploadBytes) throw badRequest('音频文件过大');
    const samples = parseJson<SampleMeta[]>(row.samples, []);
    if (row.mode === 'mic' && samples.length >= 3) throw badRequest('麦克风登记最多需要 3 段短句录音，请先提交或移除已有片段');
    if (row.mode === 'upload' && samples.length >= 1) throw badRequest('上传单人录音只需 1 个文件，请移除已有片段后重试');
    const storedPath = this.core.materials.storeFile(`voice/${enrollmentId}`, file.filename, file.data);
    samples.push({
      id: newId('vs'),
      filename: file.filename,
      storedPath,
      mimeType: file.mimeType || 'application/octet-stream',
      sizeBytes: file.data.length,
      addedAt: nowIso(this.core.now()),
    });
    this.updateSamples(enrollmentId, samples);
    return this.enrollmentView(this.requireOwnEnrollment(user, enrollmentId));
  }

  removeSample(user: SessionUser, enrollmentId: string, sampleId: string): Record<string, unknown> {
    const row = this.requireOwnEnrollment(user, enrollmentId);
    if (row.status !== 'draft') throw conflict('登记任务已提交或已结束', 'not_draft');
    const samples = parseJson<SampleMeta[]>(row.samples, []);
    const idx = samples.findIndex((s) => s.id === sampleId);
    if (idx < 0) throw notFound('录音片段不存在');
    const [removed] = samples.splice(idx, 1);
    this.core.materials.deleteStored(removed.storedPath);
    this.updateSamples(enrollmentId, samples);
    return this.enrollmentView(this.requireOwnEnrollment(user, enrollmentId));
  }

  async addHistorySample(user: SessionUser, enrollmentId: string, segmentId: string): Promise<Record<string, unknown>> {
    const row = this.requireOwnEnrollment(user, enrollmentId);
    if (row.mode !== 'history') throw badRequest('只有历史片段登记模式可以选择历史片段');
    if (row.status !== 'draft') throw conflict('登记任务已提交或已结束', 'not_draft');
    const samples = parseJson<SampleMeta[]>(row.samples, []);
    if (samples.length >= 1) throw badRequest('历史片段登记只需选择 1 个单人片段，请先移除已有片段');
    const seg = this.core.db.get<SegmentRow>('SELECT * FROM transcript_segments WHERE id = ?', segmentId);
    if (!seg) throw notFound('片段不存在');
    if (seg.assigned_user_id !== user.id) throw forbidden('只能选择已明确归属本人的单人片段');
    if (!seg.solo) throw badRequest('该片段被标记为多人重叠或待核对，不能用于声纹登记');
    const meeting = this.core.db.get<MeetingRow>('SELECT * FROM meetings WHERE id = ?', seg.meeting_id);
    if (!meeting || !canAccessMeeting(this.core, meeting.id, user.id)) throw forbidden('没有权限访问该历史会议片段');
    const mat = this.core.db.get<MaterialRow>('SELECT * FROM materials WHERE id = ?', seg.material_id);
    if (!mat || mat.kind !== 'audio') throw badRequest('只有录音资料中的片段可用于声纹登记');
    const durationMs = seg.end_ms - seg.start_ms;
    if (durationMs < 800) throw badRequest('所选片段过短，请选择更长的单人发言片段');
    const dir = this.samplesDir(enrollmentId);
    fs.mkdirSync(dir, { recursive: true });
    const outPath = path.join(dir, `${newId('vs')}.wav`);
    try {
      await cropAudioToWav(this.core.materials.absPath(mat.stored_path), mat.original_filename, seg.start_ms, seg.end_ms, outPath, { ffmpegPath: this.core.config.ffmpegPath ?? undefined });
    } catch (e) {
      throw badRequest(`提取历史片段音频失败：${e instanceof Error ? e.message : '未知错误'}`);
    }
    const rel = path.posix.join('uploads', 'voice', enrollmentId, path.basename(outPath));
    samples.push({
      id: newId('vs'),
      filename: `历史片段_${meeting.title.slice(0, 20)}.wav`,
      storedPath: rel,
      mimeType: 'audio/wav',
      sizeBytes: fs.statSync(outPath).size,
      addedAt: nowIso(this.core.now()),
      sourceSegmentId: seg.id,
      meetingId: meeting.id,
      startMs: seg.start_ms,
      endMs: seg.end_ms,
      durationMs,
    });
    this.updateSamples(enrollmentId, samples);
    return this.enrollmentView(this.requireOwnEnrollment(user, enrollmentId));
  }

  private cleanupEnrollmentFiles(enrollmentId: string, samples: SampleMeta[]): void {
    for (const s of samples) {
      this.core.materials.deleteStored(s.storedPath);
    }
    try {
      const dir = this.samplesDir(enrollmentId);
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  async submitEnrollment(user: SessionUser, enrollmentId: string): Promise<Record<string, unknown>> {
    const row = this.requireOwnEnrollment(user, enrollmentId);
    if (row.status !== 'draft') throw conflict('登记任务已提交或已结束', 'not_draft');
    const samples = parseJson<SampleMeta[]>(row.samples, []);
    const required = row.mode === 'mic' ? 3 : 1;
    if (samples.length < required) {
      throw badRequest(row.mode === 'mic' ? `麦克风登记需要 3 段短句录音，当前 ${samples.length} 段` : '请先添加 1 个单人录音或历史片段');
    }
    const settings = this.core.settings.getVoice();
    const engine = this.engine();
    const opts = row.mode === 'mic' ? { minMs: settings.micSampleMinMs, maxMs: settings.micSampleMaxMs } : { minMs: settings.uploadSampleMinMs, maxMs: settings.uploadSampleMaxMs };
    const checks: { sampleId: string; filename: string; ok: boolean; issues: string[]; durationMs: number; similarity?: number }[] = [];
    const embeddings: Float32Array[] = [];
    let failureReason: string | null = null;
    const now = nowIso(this.core.now());
    try {
      for (const sample of samples) {
        try {
          const abs = this.core.materials.absPath(sample.storedPath);
          const decoded = await decodeAudioFile(abs, sample.filename, { ffmpegPath: this.core.config.ffmpegPath ?? undefined });
          const res = await engine.checkSample(decoded.samples, decoded.sampleRate, opts);
          checks.push({ sampleId: sample.id, filename: sample.filename, ok: res.ok, issues: res.issues, durationMs: res.durationMs });
          if (res.ok && res.embedding) embeddings.push(res.embedding);
          else if (!res.ok) {
            failureReason = failureReason ?? `录音「${sample.filename}」不合格：${res.issues.join('；')}`;
          }
        } catch (e) {
          const msg = e instanceof ProviderError ? e.message : e instanceof Error ? e.message : '音频处理失败';
          checks.push({ sampleId: sample.id, filename: sample.filename, ok: false, issues: [msg], durationMs: 0 });
          failureReason = failureReason ?? `录音「${sample.filename}」无法处理：${msg}`;
        }
      }
      if (!failureReason && embeddings.length === required) {
        if (row.mode === 'mic') {
          let minSim = 1;
          for (let i = 0; i < embeddings.length; i++) {
            for (let j = i + 1; j < embeddings.length; j++) {
              const sim = engine.compare(embeddings[i], embeddings[j]);
              minSim = Math.min(minSim, sim);
              checks[i].similarity = Math.min(checks[i].similarity ?? 1, sim);
              checks[j].similarity = Math.min(checks[j].similarity ?? 1, sim);
            }
          }
          if (minSim < settings.consistencyThreshold) {
            failureReason = `三次录音样本声音一致性不足（相似度 ${minSim.toFixed(2)}），请在同一安静环境下重新录制`;
          }
        }
      } else if (!failureReason && embeddings.length !== required) {
        failureReason = '部分录音无法提取有效的声纹特征';
      }

      if (failureReason) {
        this.core.db.run(
          "UPDATE voice_enrollments SET status = 'rejected', checks = ?, reject_reason = ?, updated_at = ?, completed_at = ? WHERE id = ?",
          JSON.stringify(checks),
          failureReason,
          now,
          now,
          enrollmentId,
        );
        return { status: 'rejected', rejectReason: failureReason, checks, enrollment: this.enrollmentView(this.requireOwnEnrollment(user, enrollmentId)) };
      }

      const templateEmbedding = meanEmbedding(embeddings);
      const templateId = newId('vp');
      const consent = this.getConsent(user.id);
      this.core.db.tx(() => {
        this.core.db.run(
          "UPDATE voiceprint_templates SET status = 'revoked', revoked_at = ?, feature_enc = ?, feature_dim = 0 WHERE user_id = ? AND status = 'active'",
          now,
          Buffer.alloc(0),
          user.id,
        );
        this.core.db.run(
          `INSERT INTO voiceprint_templates(id, user_id, engine, model_version, feature_enc, feature_dim, source, enrollment_id, status, consent_at, consent_version, created_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
          templateId,
          user.id,
          engine.name,
          engine.version,
          this.core.secretBox.encryptBuffer(Buffer.from(JSON.stringify(Array.from(templateEmbedding)))),
          templateEmbedding.length,
          row.mode,
          enrollmentId,
          consent?.consentedAt ?? row.consent_at,
          consent?.version ?? row.consent_version,
          now,
        );
        this.core.db.run(
          "UPDATE voice_enrollments SET status = 'completed', checks = ?, reject_reason = NULL, updated_at = ?, completed_at = ? WHERE id = ?",
          JSON.stringify(checks),
          now,
          now,
          enrollmentId,
        );
      });
      this.core.audit(user.id, 'voice.enroll_completed', 'voiceprint', templateId, { mode: row.mode });
      return {
        status: 'completed',
        checks,
        template: { id: templateId, engine: engine.name, modelVersion: engine.version, source: row.mode },
        enrollment: this.enrollmentView(this.requireOwnEnrollment(user, enrollmentId)),
      };
    } finally {
      // Enrollment-only recordings are deleted after processing, whether accepted or rejected.
      this.cleanupEnrollmentFiles(enrollmentId, samples);
    }
  }

  revoke(user: SessionUser): Record<string, unknown> {
    const now = nowIso(this.core.now());
    const res = this.core.db.run(
      "UPDATE voiceprint_templates SET status = 'revoked', revoked_at = ?, feature_enc = ?, feature_dim = 0 WHERE user_id = ? AND status = 'active'",
      now,
      Buffer.alloc(0),
      user.id,
    );
    this.core.audit(user.id, 'voice.revoke', 'user', user.id, { count: res.changes });
    return { revoked: res.changes };
  }

  private templateEmbedding(row: VoiceTemplateRow): Float32Array | null {
    try {
      if (!row.feature_enc || row.feature_enc.length === 0) return null;
      const json = this.core.secretBox.decryptBuffer(Buffer.from(row.feature_enc)).toString('utf8');
      const arr = JSON.parse(json);
      if (!Array.isArray(arr) || arr.length === 0) return null;
      return Float32Array.from(arr as number[]);
    } catch {
      return null;
    }
  }

  /** Builds a speaker-level embedding from the speaker's stored segments (no need to re-run diarization). */
  private async embedSpeakerSegments(
    embed: (samples: Float32Array, sampleRate: number) => Float32Array | Promise<Float32Array>,
    samples: Float32Array,
    sampleRate: number,
    segs: SegmentRow[],
  ): Promise<Float32Array | null> {
    const ranked = [...segs].sort((a, b) => b.end_ms - b.start_ms - (a.end_ms - a.start_ms));
    const solo = ranked.filter((s) => s.solo && s.end_ms - s.start_ms >= 300);
    const pool = solo.length > 0 ? solo : ranked.filter((s) => s.end_ms - s.start_ms >= 200);
    if (pool.length === 0) return null;
    const maxSamples = sampleRate * 30;
    const parts: Float32Array[] = [];
    let total = 0;
    for (const s of pool.slice(0, 10)) {
      const a = Math.max(0, Math.floor((s.start_ms / 1000) * sampleRate));
      const b = Math.min(samples.length, Math.ceil((s.end_ms / 1000) * sampleRate));
      if (b - a < Math.floor(sampleRate * 0.2)) continue;
      const room = maxSamples - total;
      if (room <= 0) break;
      const slice = samples.subarray(a, Math.min(b, a + room));
      parts.push(slice);
      total += slice.length;
    }
    if (parts.length === 0) return null;
    const concat = new Float32Array(total);
    let offset = 0;
    for (const p of parts) {
      concat.set(p, offset);
      offset += p.length;
    }
    const emb = await embed(concat, sampleRate);
    return emb && emb.length > 0 ? emb : null;
  }

  /** Match diarized speakers to registered attendees only. Unregistered speakers keep numbered labels. */
  async matchSpeakersForMaterial(materialId: string): Promise<Record<string, unknown>> {
    const mat = this.core.db.get<MaterialRow>('SELECT * FROM materials WHERE id = ?', materialId);
    if (!mat) throw notFound('资料不存在');
    const now = nowIso(this.core.now());
    const resetAll = (): void => {
      this.core.db.run(
        "UPDATE transcript_segments SET assigned_user_id = NULL, suggested_user_id = NULL, display_name = NULL, match_confidence = NULL, match_status = CASE WHEN solo = 0 THEN 'overlap' ELSE 'unmatched' END, updated_at = ? WHERE material_id = ?",
        now,
        materialId,
      );
    };
    const participantIds = new Set(
      this.core.db.all<{ user_id: string }>('SELECT user_id FROM meeting_participants WHERE meeting_id = ?', mat.meeting_id).map((r) => r.user_id),
    );
    const meeting = this.core.db.get<MeetingRow>('SELECT * FROM meetings WHERE id = ?', mat.meeting_id);
    if (meeting) participantIds.add(meeting.organizer_id);
    if (participantIds.size === 0) {
      resetAll();
      return { matches: [] };
    }
    const placeholders = [...participantIds].map(() => '?').join(',');
    const templates = this.core.db.all<VoiceTemplateRow>(
      `SELECT * FROM voiceprint_templates WHERE status = 'active' AND user_id IN (${placeholders})`,
      ...participantIds,
    );
    const engine = this.engine();
    const candidates: { userId: string; name: string; embedding: Float32Array }[] = [];
    for (const t of templates) {
      // Voiceprints are only comparable when produced by the same engine and model version.
      if (t.engine !== engine.name || t.model_version !== engine.version) continue;
      const emb = this.templateEmbedding(t);
      if (!emb) continue;
      const u = this.core.db.get<{ display_name: string }>('SELECT display_name FROM users WHERE id = ?', t.user_id);
      if (!u) continue;
      candidates.push({ userId: t.user_id, name: u.display_name, embedding: emb });
    }
    if (candidates.length === 0) {
      resetAll();
      return { matches: [] };
    }
    const settings = this.core.settings.getVoice();
    const abs = this.core.materials.absPath(mat.stored_path);
    const decoded = await decodeAudioFile(abs, mat.original_filename, { ffmpegPath: this.core.config.ffmpegPath ?? undefined });
    let analysis: VoiceAnalysis | null = null;
    if (!engine.embed) analysis = await engine.analyze(decoded.samples, decoded.sampleRate);
    const segments = this.core.db.all<SegmentRow>('SELECT * FROM transcript_segments WHERE material_id = ? ORDER BY seq ASC', materialId);
    const speakerKeys = [...new Set(segments.map((s) => s.speaker_key))];
    const matches: Record<string, unknown>[] = [];
    for (const key of speakerKeys) {
      const keySegs = segments.filter((s) => s.speaker_key === key);
      let emb: Float32Array | null | undefined = null;
      if (engine.embed) {
        emb = await this.embedSpeakerSegments(engine.embed.bind(engine), decoded.samples, decoded.sampleRate, keySegs);
      } else if (analysis) {
        emb = analysis.speakerEmbeddings[key];
        if (!emb || emb.every((v) => v === 0)) {
          // Fallback: duration-weighted mean of segment embeddings for this speaker key.
          const segEmbs = analysis.segments.filter((s) => s.speakerKey === key).map((s) => s.embedding);
          if (segEmbs.length > 0) emb = meanEmbedding(segEmbs);
        }
      }
      let best: { userId: string; name: string; score: number } | null = null;
      if (emb) {
        for (const cand of candidates) {
          const score = cosineSimilarity(emb, cand.embedding);
          if (!best || score > best.score) best = { userId: cand.userId, name: cand.name, score };
        }
      }
      const score = best?.score ?? 0;
      const matched = best && score >= settings.matchThreshold;
      const uncertain = best && !matched && score >= settings.uncertainThreshold;
      for (const seg of keySegs) {
        if (!seg.solo) {
          this.core.db.run(
            "UPDATE transcript_segments SET assigned_user_id = NULL, suggested_user_id = ?, display_name = NULL, match_status = 'overlap', match_confidence = ?, updated_at = ? WHERE id = ?",
            uncertain || matched ? best!.userId : null,
            best ? Number(score.toFixed(4)) : null,
            now,
            seg.id,
          );
        } else if (matched) {
          this.core.db.run(
            "UPDATE transcript_segments SET assigned_user_id = ?, suggested_user_id = NULL, display_name = ?, match_status = 'matched', match_confidence = ?, updated_at = ? WHERE id = ?",
            best!.userId,
            best!.name,
            Number(score.toFixed(4)),
            now,
            seg.id,
          );
        } else if (uncertain) {
          this.core.db.run(
            "UPDATE transcript_segments SET assigned_user_id = NULL, suggested_user_id = ?, display_name = NULL, match_status = 'uncertain', match_confidence = ?, updated_at = ? WHERE id = ?",
            best!.userId,
            Number(score.toFixed(4)),
            now,
            seg.id,
          );
        } else {
          this.core.db.run(
            "UPDATE transcript_segments SET assigned_user_id = NULL, suggested_user_id = NULL, display_name = NULL, match_status = 'unmatched', match_confidence = ?, updated_at = ? WHERE id = ?",
            best ? Number(score.toFixed(4)) : null,
            now,
            seg.id,
          );
        }
      }
      matches.push({
        speakerKey: key,
        status: matched ? 'matched' : uncertain ? 'uncertain' : 'unmatched',
        userId: matched ? best!.userId : null,
        displayName: matched ? best!.name : null,
        suggestedUserId: uncertain || matched ? best!.userId : null,
        suggestedName: uncertain || matched ? best!.name : null,
        confidence: best ? Number(score.toFixed(4)) : null,
        hasOverlapSegments: keySegs.some((s) => !s.solo),
      });
    }
    return { matches };
  }
}
