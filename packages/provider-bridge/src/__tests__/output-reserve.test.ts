import { describe, it, expect } from 'vitest';
import type { ModelCapabilities } from '@agw/types';
import { MODEL_DEFAULTS } from '../models.js';
import { DEFAULT_THINKING_BUDGET_TOKENS, requestOutputReserve } from '../output-reserve.js';

const anthropic: ModelCapabilities = { ...MODEL_DEFAULTS, provider: 'anthropic', maxOutputTokens: 16_000, contextWindow: 200_000 };

describe('requestOutputReserve', () => {
  it('reserves the output limit when thinking is off', () => {
    const reserve = requestOutputReserve(anthropic);

    expect(reserve).toBe(16_000);
  });

  it('adds the configured thinking budget, as the Anthropic request does', () => {
    const reserve = requestOutputReserve(anthropic, { enabled: true, mode: 'enabled', budgetTokens: 4_000 });

    expect(reserve).toBe(20_000);
  });

  it('adds the default thinking budget when none is configured', () => {
    const reserve = requestOutputReserve(anthropic, { enabled: true, mode: 'adaptive' });

    expect(reserve).toBe(16_000 + DEFAULT_THINKING_BUDGET_TOKENS);
  });

  it('adds no thinking budget for providers whose adapter does not request one', () => {
    const reserve = requestOutputReserve({ ...anthropic, provider: 'openai' }, { enabled: true, mode: 'adaptive' });

    expect(reserve).toBe(16_000);
  });

  it('reserves nothing for Gemini, whose window is its input limit', () => {
    const reserve = requestOutputReserve({ ...anthropic, provider: 'gemini' }, { enabled: true, mode: 'adaptive' });

    expect(reserve).toBe(0);
  });
});
