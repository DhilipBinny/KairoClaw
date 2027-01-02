import { describe, it, expect } from 'vitest';
import type { GatewayConfig } from '@agw/types';
import { ProviderRegistry } from '../registry.js';

const config = {
  model: { primary: 'anthropic/claude-sonnet-4-6' },
  providers: { anthropic: {}, openai: {}, ollama: {}, compatible: [{ id: 'nvidia', name: 'NVIDIA' }] },
  models: { capabilities: {}, compatibleCapabilities: {} },
} as unknown as GatewayConfig;

const secrets = { get: (ns: string, key: string) => (`${ns}.${key}` === 'providers.compatible.nvidia.baseUrl' ? 'https://203.0.113.10/v1' : undefined) };

describe('ProviderRegistry.ready', () => {
  it('sees no providers synchronously before the registry has loaded', () => {
    const registry = new ProviderRegistry(config);
    registry.setSecretsResolver(secrets);

    expect(registry.hasProviderSync('nvidia')).toBe(false);
  });

  it('makes synchronous checks see every stored credential once awaited', async () => {
    const registry = new ProviderRegistry(config);
    registry.setSecretsResolver(secrets);

    await registry.ready();

    expect(registry.hasProviderSync('nvidia')).toBe(true);
  });

  it('waits for a reinit that is still running', async () => {
    const registry = new ProviderRegistry(config);
    registry.setSecretsResolver(secrets);
    await registry.ready();
    const reinit = registry.reinitProviders();

    await registry.ready();

    expect(registry.hasProviderSync('nvidia')).toBe(true);
    await reinit;
  });
});
