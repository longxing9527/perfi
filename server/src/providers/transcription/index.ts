import type { Core } from '../../core.ts';
import { createVoiceEngine } from '../voice/index.ts';
import type { VoiceEngine } from '../voice/types.ts';
import { ExternalApiTranscriptionProvider } from './externalApi.ts';
import { LocalWhisperProvider } from './localWhisper.ts';
import { PlaceholderTranscriptionProvider } from './placeholder.ts';
import type { TranscribeProvider } from './types.ts';

export interface TranscriptionProviderOverride {
  provider?: 'local' | 'api';
  local?: {
    engine?: 'placeholder' | 'whisper_cpp';
    whisperBin?: string;
    whisperModelPath?: string;
    diarizationEngine?: 'placeholder' | 'sherpa' | 'sherpa_cli';
    sherpaSegmentationModel?: string;
    sherpaEmbeddingModel?: string;
    sherpaNumSpeakers?: string;
  };
  api?: { baseUrl?: string; model?: string; apiKey?: string };
}

export function createTranscriptionProvider(core: Core, providerName?: 'local' | 'api', override?: TranscriptionProviderOverride): TranscribeProvider {
  const cfg = core.settings.getTranscription();
  const selected = providerName ?? override?.provider ?? cfg.provider;
  const voiceEngine: VoiceEngine = override
    ? createVoiceEngineForOverride(core, override)
    : createVoiceEngine(core);
  if (selected === 'api') {
    const baseUrl = override?.api?.baseUrl ?? cfg.api.baseUrl;
    const model = override?.api?.model ?? cfg.api.model;
    const apiKey = override?.api?.apiKey ?? core.settings.decryptSecret(cfg.api.apiKeyEnc);
    return new ExternalApiTranscriptionProvider({
      baseUrl,
      apiKey,
      model,
      timeoutMs: core.config.providerTimeoutMs,
      ffmpegPath: core.config.ffmpegPath,
      voiceEngine,
    });
  }
  const engine = override?.local?.engine ?? cfg.local.engine;
  if (engine === 'whisper_cpp') {
    return new LocalWhisperProvider({
      whisperBin: override?.local?.whisperBin ?? cfg.local.whisperBin,
      modelPath: override?.local?.whisperModelPath ?? cfg.local.whisperModelPath,
      ffmpegPath: core.config.ffmpegPath,
      timeoutMs: core.config.providerTimeoutMs,
      voiceEngine,
    });
  }
  return new PlaceholderTranscriptionProvider(voiceEngine, core.config.ffmpegPath);
}

function createVoiceEngineForOverride(core: Core, override: TranscriptionProviderOverride): VoiceEngine {
  const o = override.local;
  if (o && (o.diarizationEngine || o.sherpaSegmentationModel !== undefined || o.sherpaEmbeddingModel !== undefined || o.sherpaNumSpeakers !== undefined)) {
    const base = core.settings.getTranscription();
    const local = { ...base.local };
    if (o.diarizationEngine) local.diarizationEngine = o.diarizationEngine === 'placeholder' ? 'placeholder' : 'sherpa';
    if (o.sherpaSegmentationModel !== undefined) local.sherpaSegmentationModel = o.sherpaSegmentationModel;
    if (o.sherpaEmbeddingModel !== undefined) local.sherpaEmbeddingModel = o.sherpaEmbeddingModel;
    if (o.sherpaNumSpeakers !== undefined) local.sherpaNumSpeakers = o.sherpaNumSpeakers;
    const fakeCore = { settings: { getTranscription: () => ({ ...base, local }) } } as unknown as Core;
    return createVoiceEngine(fakeCore);
  }
  return createVoiceEngine(core);
}

export * from './types.ts';
