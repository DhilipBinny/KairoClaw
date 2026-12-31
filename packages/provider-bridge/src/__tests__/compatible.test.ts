import { describe, it, expect } from 'vitest';
import type { GatewayConfig } from '@agw/types';
import { getModelCapabilities } from '../models.js';
import { ProviderRegistry } from '../registry.js';

const MODEL = 'deepseek-ai/deepseek-v4-pro';

function configWith(overrides: Partial<GatewayConfig['models']> = {}): GatewayConfig {
  return {
    model: { primary: 'anthropic/claude-sonnet-4-6' },
    providers: { anthropic: {}, openai: {}, ollama: {}, compatible: [{ id: 'nvidia', name: 'NVIDIA' }] },
    models: { capabilities: {}, compatibleCapabilities: {}, ...overrides },
  } as unknown as GatewayConfig;
}

describe('compatible endpoint pricing', () => {
  it('uses the price saved for that endpoint', () => {
    const config = configWith({ compatibleCapabilities: { nvidia: { [MODEL]: { costPer1M: { input: 0.5, output: 2 } } } } });

    expect(getModelCapabilities(`nvidia/${MODEL}`, config).costPer1M).toEqual({ input: 0.5, output: 2 });
  });

  it('never borrows the shared price for the same model id', () => {
    const config = configWith({ capabilities: { [MODEL]: { costPer1M: { input: 9, output: 9 } } } });

    expect(getModelCapabilities(`nvidia/${MODEL}`, config).costPer1M).toBeNull();
  });

  it('never borrows the built-in price of a well-known model id', () => {
    expect(getModelCapabilities('nvidia/gpt-4o-mini', configWith()).costPer1M).toBeNull();
  });

  it('reports the endpoint as the provider', () => {
    expect(getModelCapabilities(`nvidia/${MODEL}`, configWith()).provider).toBe('nvidia');
  });

  it('leaves refs for other providers unchanged', () => {
    expect(getModelCapabilities('openai/gpt-4o-mini', configWith()).costPer1M).toEqual({ input: 0.15, output: 0.6 });
  });
});

describe('compatible endpoint registration', () => {
  const secrets = (values: Record<string, string>) => ({ get: (ns: string, key: string) => values[`${ns}.${key}`] });

  it('registers an endpoint whose address is saved', async () => {
    const registry = new ProviderRegistry(configWith());
    registry.setSecretsResolver(secrets({ 'providers.compatible.nvidia.baseUrl': 'https://203.0.113.10/v1' }));

    await registry.reinitProviders();

    expect(registry.hasProviderSync('nvidia')).toBe(true);
  });

  it('skips an endpoint with no saved address', async () => {
    const registry = new ProviderRegistry(configWith());
    registry.setSecretsResolver(secrets({}));

    await registry.reinitProviders();

    expect(registry.hasProviderSync('nvidia')).toBe(false);
  });
});
