import type { Core } from '../../core.ts';
import { MockTextProvider } from './mock.ts';
import { OpenAICompatibleTextProvider } from './openai.ts';
import type { TextProvider } from './types.ts';

export interface ActiveTextProvider {
  provider: TextProvider;
  label: string;
  version: string;
}

export function createActiveTextProvider(core: Core, overrides?: { mode?: 'mock' | 'openai'; baseUrl?: string; model?: string; apiKey?: string }): ActiveTextProvider {
  const cfg = core.settings.getText();
  const mode = overrides?.mode ?? cfg.mode;
  if (mode === 'openai') {
    const apiKey = overrides?.apiKey ?? core.settings.decryptSecret(cfg.apiKeyEnc);
    const provider = new OpenAICompatibleTextProvider({
      baseUrl: overrides?.baseUrl ?? cfg.baseUrl,
      apiKey,
      model: overrides?.model ?? cfg.model,
      timeoutMs: core.config.providerTimeoutMs,
    });
    return {
      provider,
      label: 'openai-compatible',
      version: `${provider.version}`,
    };
  }
  const provider = new MockTextProvider();
  return { provider, label: provider.name, version: provider.version };
}

export * from './types.ts';
