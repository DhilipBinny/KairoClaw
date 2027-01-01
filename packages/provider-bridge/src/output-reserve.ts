/**
 * How much of a model's context window a request sets aside for the reply.
 *
 * Callers that budget the prompt (compaction) subtract this from the context
 * window so the history plus the reply still fit.
 */
import type { ModelCapabilities, ThinkingConfig } from '@agw/types';
import { GEMINI_PROVIDER_ID } from './gemini.js';

/** Provider id of models served by the Anthropic adapter, the only one that requests a thinking budget on top of max_tokens. */
const ANTHROPIC_PROVIDER_ID = 'anthropic';

/** Thinking budget the Anthropic adapter sends when the config does not set one. */
export const DEFAULT_THINKING_BUDGET_TOKENS = 10_000;

/** Thinking budget a request actually uses: the configured one, else the default. */
export function effectiveThinkingBudget(thinking: ThinkingConfig | undefined): number {
  if (!thinking?.enabled) return 0;
  return thinking.budgetTokens || DEFAULT_THINKING_BUDGET_TOKENS;
}

/**
 * Tokens to reserve for the reply. For Anthropic this matches what the
 * adapter requests: max_tokens = maxOutputTokens, plus the thinking budget
 * when thinking is on. Other providers whose window covers input and output
 * together (OpenAI-style) reserve their output limit; their adapters send no
 * separate thinking budget, so none is added.
 *
 * Gemini is the exception: its contextWindow comes from the model's input
 * token limit and the reply has a separate output limit, so nothing is taken
 * from the input window. This is an approximation of Google's accounting.
 */
export function requestOutputReserve(caps: ModelCapabilities, thinking?: ThinkingConfig): number {
  if (caps.provider === GEMINI_PROVIDER_ID) return 0;
  const thinkingBudget = caps.provider === ANTHROPIC_PROVIDER_ID ? effectiveThinkingBudget(thinking) : 0;
  return caps.maxOutputTokens + thinkingBudget;
}
