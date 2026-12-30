import { describe, it, expect } from 'vitest';
import { configSchema } from '../config/schema.js';

describe('image generation config schema', () => {
  it('defaults to no image model and the documented limits', () => {
    const parsed = configSchema.parse({});
    expect([parsed.model.image, parsed.tools.imageGeneration]).toEqual([
      '', { defaultQuality: 'medium', maxQuality: 'high', monthlyCapUsd: 20, perUserDailyLimit: 25 },
    ]);
  });

  it('accepts a provider/model image ref', () => {
    const parsed = configSchema.parse({ model: { image: 'openai/gpt-image-2.6-flare' } });
    expect(parsed.model.image).toBe('openai/gpt-image-2.6-flare');
  });

  it('rejects an image model without a provider prefix', () => {
    expect(configSchema.safeParse({ model: { image: 'gpt-image-2.6-flare' } }).success).toBe(false);
  });

  it('rejects a provider that has no image adapter', () => {
    expect(configSchema.safeParse({ model: { image: 'anthropic/claude-sonnet-4-6' } }).success).toBe(false);
  });

  it('rejects a negative monthly cap', () => {
    expect(configSchema.safeParse({ tools: { imageGeneration: { monthlyCapUsd: -1 } } }).success).toBe(false);
  });

  it('rejects an unknown quality', () => {
    expect(configSchema.safeParse({ tools: { imageGeneration: { maxQuality: 'max' } } }).success).toBe(false);
  });
});
