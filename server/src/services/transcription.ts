import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Core } from '../core.ts';
import { parseJson } from '../db/database.ts';
import { encodeWav } from '../lib/audio.ts';
import { ProviderError } from '../lib/errors.ts';
import { nowIso } from '../lib/time.ts';
import { createTranscriptionProvider } from '../providers/transcription/index.ts';
import type { TranscriptionProviderOverride } from '../providers/transcription/index.ts';
import { probeVoiceEngine } from '../providers/voice/index.ts';
import type { JobRow, MaterialRow } from './rows.ts';

export class TranscriptionService {
  core: Core;

  constructor(core: Core) {
    this.core = core;
  }

  async runJob(job: JobRow): Promise<void> {
    const payload = parseJson<Record<string, unknown>>(job.payload, {});
    const materialId = String(payload.materialId ?? '');
    const providerName: 'local' | 'api' = payload.provider === 'api' ? 'api' : 'local';
    const mat = this.core.db.get<MaterialRow>('SELECT * FROM materials WHERE id = ?', materialId);
    if (!mat || mat.kind !== 'audio') return;
    if (mat.status === 'ready') return;
    const now = nowIso(this.core.now());
    this.core.db.run("UPDATE materials SET status = 'processing', progress = 5, error_message = NULL, updated_at = ? WHERE id = ?", now, materialId);
    // Provider was fixed when the job was created; retries keep the same provider and never auto-switch.
    const provider = createTranscriptionProvider(this.core, providerName);
    let lastWritten = 0;
    const result = await provider.transcribe({
      audioPath: this.core.materials.absPath(mat.stored_path),
      filename: mat.original_filename,
      language: 'zh',
      onProgress: (p: number) => {
        const val = Math.max(5, Math.min(95, Math.round(p)));
        if (val > lastWritten) {
          lastWritten = val;
          this.core.db.run('UPDATE materials SET progress = ?, updated_at = ? WHERE id = ? AND status = ?', val, nowIso(this.core.now()), materialId, 'processing');
        }
      },
    });
    if (!result.segments || result.segments.length === 0) {
      throw new ProviderError('invalid_response', '转写服务未返回有效片段');
    }
    this.core.materials.replaceSegments(materialId, result.segments);
    await this.core.voice.matchSpeakersForMaterial(materialId);
    const doneAt = nowIso(this.core.now());
    this.core.db.run(
      "UPDATE materials SET status = 'ready', progress = 100, engine = ?, provider = ?, duration_ms = ?, error_message = NULL, updated_at = ? WHERE id = ?",
      result.engine,
      providerName,
      result.durationMs || mat.duration_ms || null,
      doneAt,
      materialId,
    );
    this.core.audit(null, 'material.transcribed', 'material', materialId, { engine: result.engine, provider: providerName, segments: result.segments.length });
    this.core.extraction.enqueueExtraction(mat.meeting_id, materialId);
    try {
      this.core.minutes.enqueue(null, mat.meeting_id, { trigger: 'auto' });
    } catch (e) {
      // Auto minutes generation is best-effort and must never fail a completed transcription
      this.core.audit(null, 'minutes.auto_enqueue_skipped', 'meeting', mat.meeting_id, {
        reason: e instanceof Error ? e.message.slice(0, 160) : 'unknown',
      });
    }
  }

  async testTranscription(override?: TranscriptionProviderOverride): Promise<{ ok: boolean; message: string }> {
    try {
      const cfg = this.core.settings.getTranscription();
      const selected = override?.provider ?? cfg.provider;
      let baseMessage = '';
      if (selected === 'local') {
        const engine = override?.local?.engine ?? cfg.local.engine;
        if (engine === 'placeholder') {
          baseMessage = '本地占位引擎可离线运行（只做分段与说话人区分，不执行真实语音识别）。生产使用请配置 whisper.cpp 或独立转写 API。';
        } else {
          const bin = override?.local?.whisperBin ?? cfg.local.whisperBin;
          const modelPath = override?.local?.whisperModelPath ?? cfg.local.whisperModelPath;
          if (!bin || !fs.existsSync(bin)) return { ok: false, message: `未找到 whisper.cpp 可执行文件：${bin || '未填写'}` };
          if (!modelPath || !fs.existsSync(modelPath)) return { ok: false, message: `未找到 whisper.cpp 模型文件：${modelPath || '未填写'}` };
          try {
            fs.accessSync(bin, fs.constants.X_OK);
          } catch {
            return { ok: false, message: 'whisper.cpp 二进制不可执行' };
          }
          baseMessage = 'whisper.cpp 可执行文件与模型文件存在；保存后将在实际转写任务中验证。';
        }
      } else {
        const provider = createTranscriptionProvider(this.core, 'api', override);
        const tmpDir = fs.mkdtempSync(path.join((process.env.PERFI_TMP_DIR || os.tmpdir()), 'perfi-tr-test-'));
        const testPath = path.join(tmpDir, 'test.wav');
        try {
          const wav = encodeWav(new Float32Array(8000)); // 0.5s silence probe
          fs.writeFileSync(testPath, wav);
          await provider.transcribe({ audioPath: testPath, filename: 'test.wav', language: 'zh' });
          baseMessage = '独立转写 API 连接成功';
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
      const localCfg = { ...cfg.local, ...(override?.local ?? {}) };
      const voice = await probeVoiceEngine(
        {
          diarizationEngine: localCfg.diarizationEngine,
          sherpaSegmentationModel: localCfg.sherpaSegmentationModel,
          sherpaEmbeddingModel: localCfg.sherpaEmbeddingModel,
          sherpaNumSpeakers: localCfg.sherpaNumSpeakers,
        },
        this.core.config.voiceEngine,
      );
      if (!voice.ok) return { ok: false, message: `说话人区分配置不可用：${voice.message}` };
      return { ok: true, message: `${baseMessage} 说话人区分：${voice.message}` };
    } catch (e) {
      const msg = e instanceof ProviderError ? e.message : e instanceof Error ? e.message : '转写服务测试失败';
      return { ok: false, message: msg };
    }
  }
}
