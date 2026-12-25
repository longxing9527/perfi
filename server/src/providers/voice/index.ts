import fs from 'node:fs';
import os from 'node:os';
import type { Core } from '../../core.ts';
import type { TranscriptionSettings } from '../../services/settings.ts';
import { DEFAULT_SHERPA_EMBEDDING_MODEL, DEFAULT_SHERPA_SEGMENTATION_MODEL } from './defaults.ts';
import { PlaceholderVoiceEngine } from './placeholder.ts';
import { SherpaVoiceEngine } from './sherpa.ts';
import type { VoiceEngine } from './types.ts';

export { DEFAULT_SHERPA_EMBEDDING_MODEL, DEFAULT_SHERPA_SEGMENTATION_MODEL };

export type DiarizationEngineChoice = 'placeholder' | 'sherpa';

interface EngineEntry {
  key: string;
  engine: VoiceEngine;
}

let cached: EngineEntry | null = null;

export function normalizeDiarizationEngine(value: unknown): DiarizationEngineChoice {
  if (value === 'sherpa' || value === 'sherpa_cli') return 'sherpa';
  return 'placeholder';
}

/** Resolves the active diarization engine, honouring the PERFI_VOICE_ENGINE override used by tests / low-resource setups. */
export function effectiveDiarizationEngine(
  local: Pick<TranscriptionSettings['local'], 'diarizationEngine'>,
  forced?: 'placeholder' | 'sherpa' | null,
): DiarizationEngineChoice {
  const envOverride =
    forced ?? (process.env.PERFI_VOICE_ENGINE === 'placeholder' || process.env.PERFI_VOICE_ENGINE === 'sherpa' ? process.env.PERFI_VOICE_ENGINE : null);
  if (envOverride) return envOverride;
  return normalizeDiarizationEngine(local.diarizationEngine);
}

function defaultThreads(): number {
  return Math.max(1, Math.min(4, os.cpus()?.length || 2));
}

function parseNumSpeakers(raw: string): number {
  const n = Number.parseInt(String(raw ?? '-1'), 10);
  return Number.isFinite(n) && n > 0 ? Math.min(64, n) : -1;
}

export function createVoiceEngine(core: Core): VoiceEngine {
  const tr = core.settings.getTranscription();
  const local = tr.local;
  const desired = effectiveDiarizationEngine(local, core.config?.voiceEngine ?? null);
  const segModel = local.sherpaSegmentationModel || DEFAULT_SHERPA_SEGMENTATION_MODEL;
  const embModel = local.sherpaEmbeddingModel || DEFAULT_SHERPA_EMBEDDING_MODEL;
  const numSpeakers = parseNumSpeakers(local.sherpaNumSpeakers);
  const segExists = Boolean(segModel) && fs.existsSync(segModel);
  const embExists = Boolean(embModel) && fs.existsSync(embModel);
  const key = JSON.stringify([desired, segModel, segExists, embModel, embExists, numSpeakers]);

  if (cached && cached.key === key) return cached.engine;
  if (cached) {
    const old = cached.engine as VoiceEngine & { dispose?: () => void };
    try {
      old.dispose?.();
    } catch {
      // ignore dispose errors
    }
    cached = null;
  }

  let engine: VoiceEngine;
  if (desired === 'sherpa') {
    if (!segExists || !embExists) {
      const placeholder = new PlaceholderVoiceEngine();
      const missing: string[] = [];
      if (!segExists) missing.push(`说话人分割模型（${segModel || '未配置'}）`);
      if (!embExists) missing.push(`声纹嵌入模型（${embModel || '未配置'}）`);
      placeholder.fallbackReason = `未找到 sherpa-onnx 模型：${missing.join('、')}。当前临时使用占位 DSP 引擎，请下载模型并在「转写与声纹」中配置路径。`;
      engine = placeholder;
    } else {
      try {
        engine = new SherpaVoiceEngine({
          segmentationModel: segModel,
          embeddingModel: embModel,
          numSpeakers,
          numThreads: defaultThreads(),
        });
      } catch (e) {
        const placeholder = new PlaceholderVoiceEngine();
        placeholder.fallbackReason = `sherpa-onnx 初始化失败：${e instanceof Error ? e.message : String(e)}。当前临时使用占位 DSP 引擎。`;
        engine = placeholder;
      }
    }
  } else {
    engine = new PlaceholderVoiceEngine();
  }
  cached = { key, engine };
  return engine;
}

export function describeVoiceEngine(core: Core): {
  configured: DiarizationEngineChoice;
  active: string;
  version: string;
  fallbackReason: string | null;
} {
  const engine = createVoiceEngine(core);
  return {
    configured: effectiveDiarizationEngine(core.settings.getTranscription().local, core.config?.voiceEngine ?? null),
    active: engine.name,
    version: engine.version,
    fallbackReason: engine.fallbackReason ?? null,
  };
}

/** Loads both models once to validate the configuration; used by the admin settings test button. */
export async function probeVoiceEngine(
  local: {
    diarizationEngine?: string;
    sherpaSegmentationModel?: string;
    sherpaEmbeddingModel?: string;
    sherpaNumSpeakers?: string;
  },
  forced?: 'placeholder' | 'sherpa' | null,
): Promise<{ ok: boolean; message: string }> {
  const desired = effectiveDiarizationEngine(
    { diarizationEngine: (local.diarizationEngine ?? 'sherpa') as TranscriptionSettings['local']['diarizationEngine'] },
    forced ?? null,
  );
  if (desired === 'placeholder') {
    return { ok: true, message: '占位 DSP 引擎（仅用于测试/演示，不做神经网络说话人分离）' };
  }
  const segModel = local.sherpaSegmentationModel || DEFAULT_SHERPA_SEGMENTATION_MODEL;
  const embModel = local.sherpaEmbeddingModel || DEFAULT_SHERPA_EMBEDDING_MODEL;
  if (!segModel || !fs.existsSync(segModel)) return { ok: false, message: `未找到说话人分割模型：${segModel || '未填写'}` };
  if (!embModel || !fs.existsSync(embModel)) return { ok: false, message: `未找到声纹嵌入模型：${embModel || '未填写'}` };
  let engine: SherpaVoiceEngine;
  try {
    engine = new SherpaVoiceEngine({
      segmentationModel: segModel,
      embeddingModel: embModel,
      numSpeakers: parseNumSpeakers(local.sherpaNumSpeakers ?? '-1'),
      numThreads: defaultThreads(),
    });
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
  try {
    const res = await engine.probe();
    return { ok: true, message: `sherpa-onnx 模型加载成功（声纹维度 ${res.dim}，运行时 ${res.runtimeVersion}）` };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  } finally {
    engine.dispose();
  }
}

export * from './types.ts';
export { cosineSimilarity, meanEmbedding, PlaceholderVoiceEngine } from './placeholder.ts';
