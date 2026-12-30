import { describe, it, expect } from 'vitest';
import { getModelCapabilities, estimateCost, estimateUsageCost } from '../models.js';
import type { GatewayConfig } from '@agw/types';

describe('built-in pricing table (#187)', () => {
  it('resolves cost for known models without any config', () => {
    expect(getModelCapabilities('anthropic/claude-sonnet-4-6').costPer1M).toEqual({ input: 3, output: 15 });
    expect(getModelCapabilities('anthropic/claude-opus-4-8').costPer1M).toEqual({ input: 5, output: 25 });
    expect(getModelCapabilities('anthropic/claude-haiku-4-5').costPer1M).toEqual({ input: 1, output: 5 });
    expect(getModelCapabilities('anthropic/claude-fable-5').costPer1M).toEqual({ input: 10, output: 50 });
    expect(getModelCapabilities('anthropic/claude-opus-5-6').costPer1M).toEqual({ input: 4, output: 20, cacheRead: 0.2 });
    expect(getModelCapabilities('anthropic/claude-sonnet-5').costPer1M).toEqual({ input: 2, output: 10 });
    expect(getModelCapabilities('kairo-premium/claude-fable-5-2').costPer1M).toEqual({ input: 8, output: 40, cacheRead: 0.2 });
    expect(getModelCapabilities('openai/gpt-4o-mini').costPer1M).toEqual({ input: 0.15, output: 0.6 });
  });

  it('prefers the most specific match', () => {
    expect(getModelCapabilities('openai/gpt-4o').costPer1M).toEqual({ input: 2.5, output: 10 });
    expect(getModelCapabilities('openai/gpt-4o-mini').costPer1M).toEqual({ input: 0.15, output: 0.6 });
    expect(getModelCapabilities('anthropic/claude-3-5-haiku-latest').costPer1M).toEqual({ input: 0.8, output: 4 });
    // Opus 4.x (5/25), not the retired Claude 3 Opus (15/75).
    expect(getModelCapabilities('anthropic/claude-opus-4-6').costPer1M).toEqual({ input: 5, output: 25 });
    expect(getModelCapabilities('anthropic/claude-3-opus-20240229').costPer1M).toEqual({ input: 15, output: 75 });
  });

  it('does not over-match unrelated model ids (token-boundary only)', () => {
    // Local/aliased models that merely contain a family word or "o1" must not
    // pick up a hosted-model rate.
    for (const id of ['ollama/opus-mt-en-de', 'ollama/llama3-sonnet-merge', 'ollama/studio1', 'ollama/haiku-writer-gpt2']) {
      expect(getModelCapabilities(id).costPer1M).toBeNull();
    }
  });

  it('estimateCost returns a non-zero cost for a known model', () => {
    const est = estimateCost('anthropic/claude-sonnet-4-6', 1_000_000, 1_000_000);
    expect(est).not.toBeNull();
    expect(est!.total).toBeCloseTo(18); // $3 in + $15 out
  });

  it('admin-configured cost overrides the built-in table', () => {
    const config = { models: { capabilities: { 'claude-sonnet-4-6': { costPer1M: { input: 99, output: 199 } } } } } as unknown as GatewayConfig;
    expect(getModelCapabilities('anthropic/claude-sonnet-4-6', config).costPer1M).toEqual({ input: 99, output: 199 });
  });

  it('returns null cost (and estimateCost null) for an unknown model', () => {
    expect(getModelCapabilities('someprovider/totally-unknown-model').costPer1M).toBeNull();
    expect(estimateCost('someprovider/totally-unknown-model', 1000, 1000)).toBeNull();
  });
});

describe('cache-aware cost (estimateUsageCost)', () => {
  const M = 1_000_000;

  it('prices Claude cache reads and writes with the published multipliers', () => {
    // Sonnet 4.6: $3 input → reads $0.30, 5-minute writes $3.75; output $15.
    const est = estimateUsageCost('anthropic/claude-sonnet-4-6', {
      inputTokens: 3 * M, cacheReadTokens: M, cacheWriteTokens: M, outputTokens: M,
    });
    expect(est!.total).toBeCloseTo(3 + 0.3 + 3.75 + 15);
  });

  it('uses a model-specific cache read rate when one is published', () => {
    const est = estimateUsageCost('anthropic/claude-opus-5-6', { inputTokens: M, cacheReadTokens: M, outputTokens: 0 });
    expect(est!.total).toBeCloseTo(0.2);
  });

  it('prices uncached input exactly as before', () => {
    const est = estimateUsageCost('anthropic/claude-sonnet-4-6', { inputTokens: M, outputTokens: M });
    expect(est!.total).toBeCloseTo(estimateCost('anthropic/claude-sonnet-4-6', M, M)!.total);
  });

  it('counts OpenAI cached tokens once, at the full input rate when no cached rate is known', () => {
    const est = estimateUsageCost('openai/gpt-4o', { inputTokens: M, cacheReadTokens: M / 2, outputTokens: 0 });
    expect(est!.total).toBeCloseTo(2.5);
  });

  it('uses admin cache rates when configured', () => {
    const config = { models: { capabilities: { 'claude-sonnet-4-6': { costPer1M: { input: 3, output: 15, cacheRead: 1 } } } } } as unknown as GatewayConfig;
    const est = estimateUsageCost('anthropic/claude-sonnet-4-6', { inputTokens: M, cacheReadTokens: M, outputTokens: 0 }, config);
    expect(est!.total).toBeCloseTo(1);
  });

  it('caps cache tokens at the total input and ignores negative or invalid counts', () => {
    const est = estimateUsageCost('anthropic/claude-sonnet-4-6', {
      inputTokens: M, cacheReadTokens: 5 * M, cacheWriteTokens: -10, outputTokens: Number.NaN,
    });
    expect(est!.total).toBeCloseTo(0.3);
  });

  it('returns null for a model without a price', () => {
    expect(estimateUsageCost('someprovider/unknown', { inputTokens: 10, outputTokens: 10 })).toBeNull();
  });
});

describe('price validation and overrides', () => {
  const M = 1_000_000;

  it('treats a negative or non-numeric rate as an unknown price, never a credit', () => {
    const config = { models: { capabilities: { 'claude-sonnet-4-6': { costPer1M: { input: 3, output: 15, cacheRead: -1 } } } } } as unknown as GatewayConfig;
    expect(estimateUsageCost('anthropic/claude-sonnet-4-6', { inputTokens: M, cacheReadTokens: M, outputTokens: 0 }, config)).toBeNull();
  });

  it('keeps a published cache rate when an override leaves the input price unchanged', () => {
    const config = { models: { capabilities: { 'claude-opus-5-6': { costPer1M: { input: 4, output: 20 } } } } } as unknown as GatewayConfig;
    const est = estimateUsageCost('anthropic/claude-opus-5-6', { inputTokens: M, cacheReadTokens: M, outputTokens: 0 }, config);
    expect(est!.total).toBeCloseTo(0.2);
  });

  it('re-derives cache rates when an override changes the input price', () => {
    const config = { models: { capabilities: { 'claude-opus-5-6': { costPer1M: { input: 10, output: 20 } } } } } as unknown as GatewayConfig;
    const est = estimateUsageCost('anthropic/claude-opus-5-6', { inputTokens: M, cacheReadTokens: M, outputTokens: 0 }, config);
    expect(est!.total).toBeCloseTo(1);
  });
});
