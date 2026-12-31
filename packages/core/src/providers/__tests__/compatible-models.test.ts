import { describe, it, expect } from 'vitest';
import type { GatewayConfig } from '@agw/types';
import { capabilityLocation, displayCapabilities } from '../compatible-models.js';

/** An endpoint `meta` plus a custom-address OpenAI model whose own id starts with `meta/`. */
function overlappingConfig(): GatewayConfig {
  return {
    providers: { compatible: [{ id: 'meta', name: 'Meta' }] },
    models: {
      capabilities: { 'meta/llama-3': { provider: 'openai', costPer1M: { input: 1, output: 2 } } },
      compatibleCapabilities: { meta: { 'llama-3': { provider: 'meta', costPer1M: { input: 5, output: 6 } } } },
    },
  } as unknown as GatewayConfig;
}

describe('displayCapabilities', () => {
  it('lists an OpenAI model and an endpoint model with the same name as separate rows', () => {
    const config = overlappingConfig();

    const listed = displayCapabilities(config);

    expect([listed['openai/meta/llama-3']?.costPer1M, listed['meta/llama-3']?.costPer1M])
      .toEqual([{ input: 1, output: 2 }, { input: 5, output: 6 }]);
  });

  it('keeps shared ids that match no endpoint unchanged', () => {
    const config = { models: { capabilities: { 'acme/model': { provider: 'openai' } } } } as unknown as GatewayConfig;

    expect(Object.keys(displayCapabilities(config))).toEqual(['acme/model']);
  });
});

describe('capabilityLocation', () => {
  it('files an edit of the listed OpenAI row under the OpenAI model', () => {
    const config = overlappingConfig();

    const loc = capabilityLocation(config.models, 'openai/meta/llama-3', config);

    expect([loc.map === config.models.capabilities, loc.key]).toEqual([true, 'meta/llama-3']);
  });

  it('files an edit from the OpenAI card under the OpenAI model', () => {
    const config = overlappingConfig();

    const loc = capabilityLocation(config.models, 'meta/llama-3', config, 'openai');

    expect([loc.map === config.models.capabilities, loc.key]).toEqual([true, 'meta/llama-3']);
  });

  it('files an endpoint model edit under its endpoint', () => {
    const config = overlappingConfig();

    const loc = capabilityLocation(config.models, 'meta/llama-3', config);

    expect([loc.map === config.models.compatibleCapabilities?.meta, loc.key]).toEqual([true, 'llama-3']);
  });
});
