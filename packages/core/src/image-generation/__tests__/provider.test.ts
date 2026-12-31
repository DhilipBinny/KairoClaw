import { describe, it, expect } from 'vitest';
import type { GatewayConfig } from '@agw/types';
import { resolveImageCredentials, resolveImageProvider, usesCustomImageEndpoint, type SecretsReader } from '../provider.js';

function config(image: string, openaiKey = '', baseUrl = ''): GatewayConfig {
  return {
    model: { primary: 'anthropic/claude-sonnet-4-6', fallback: '', image },
    providers: { openai: { apiKey: openaiKey, baseUrl, defaultModel: 'gpt-4o' } },
  } as unknown as GatewayConfig;
}

function secrets(values: Record<string, string>): SecretsReader {
  return { get: (ns, key) => values[`${ns}.${key}`] };
}

describe('resolveImageCredentials', () => {
  it('prefers the encrypted secrets store over config', () => {
    const creds = resolveImageCredentials('openai', config('', 'sk-config'), secrets({ 'providers.openai.apiKey': 'sk-secret' }));
    expect(creds?.apiKey).toBe('sk-secret');
  });

  it('ignores an unresolved ${ENV} placeholder in config', () => {
    expect(resolveImageCredentials('openai', config('', '${OPENAI_API_KEY}'))).toBeNull();
  });

  it('passes a custom base URL through', () => {
    const creds = resolveImageCredentials('openai', config('', 'sk-x', 'https://proxy.example/v1'));
    expect(creds?.baseUrl).toBe('https://proxy.example/v1');
  });
});

describe('resolveImageProvider', () => {
  it('returns the adapter and model for a configured image model with a key', () => {
    const resolved = resolveImageProvider(config('openai/gpt-image-2.6-flare', 'sk-x'));
    expect([resolved?.provider.id, resolved?.ref.model]).toEqual(['openai', 'gpt-image-2.6-flare']);
  });

  it('returns null when no image model is chosen', () => {
    expect(resolveImageProvider(config('', 'sk-x'))).toBeNull();
  });

  it('returns null when the provider has no key', () => {
    expect(resolveImageProvider(config('openai/gpt-image-2.6-flare'))).toBeNull();
  });

  it('returns null for a provider without an image adapter', () => {
    expect(resolveImageProvider(config('anthropic/claude-sonnet-4-6', 'sk-x'))).toBeNull();
  });
});

describe('Gemini image credentials', () => {
  it('reads the key from the secrets store only, with no address', () => {
    const creds = resolveImageCredentials('gemini', config(''), secrets({ 'providers.gemini.apiKey': 'AIza-secret' }));
    expect(creds).toEqual({ apiKey: 'AIza-secret' });
  });

  it('returns null when no Gemini key is saved', () => {
    expect(resolveImageCredentials('gemini', config('', 'sk-openai'))).toBeNull();
  });

  it('resolves a gemini/<model> image model to the Gemini adapter', () => {
    const resolved = resolveImageProvider(config('gemini/gemini-nano-banana-3'), secrets({ 'providers.gemini.apiKey': 'AIza-secret' }));
    expect([resolved?.provider.id, resolved?.ref.model]).toEqual(['gemini', 'gemini-nano-banana-3']);
  });

  it('never reports a custom endpoint for Gemini', () => {
    expect([
      usesCustomImageEndpoint('gemini', config('')),
      usesCustomImageEndpoint('openai', config('', 'sk-x', 'https://proxy.example/v1')),
    ]).toEqual([false, true]);
  });
});
