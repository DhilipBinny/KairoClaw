import type { TokenRates } from '@agw/types';

/**
 * Built-in model pricing — USD per 1,000,000 tokens.
 *
 * WHY THIS EXISTS: no provider API returns pricing, so a cost estimate needs a
 * static source. Anthropic rates below are the published list prices; OpenAI
 * rates are public list-price estimates and drift over time. Treat them as
 * defaults only. Precedence at runtime:
 *   1. admin config  (models.capabilities[*].costPer1M)  — always wins
 *   2. this table     (matched by longest token-boundary substring of the id)
 *   3. null           (unknown model → cost not estimated, never fabricated)
 *
 * MATCHING: a key matches only on token boundaries (start/end or a non-alphanumeric
 * separator on each side), so "o1" doesn't match "studio1" and "sonnet" doesn't
 * match "llama3-sonnet". Keys are intentionally specific (e.g. "claude-opus-4",
 * "gpt-4o-mini") rather than bare family words, so a locally-hosted model named
 * after a family word isn't billed at a hosted-model rate.
 *
 * MAINTENANCE: update the table and bump PRICING_AS_OF.
 * Sources: https://www.anthropic.com/pricing  ·  https://openai.com/api/pricing
 *          ·  https://ai.google.dev/gemini-api/docs/pricing
 */
export const PRICING_AS_OF = '2026-12-31';

export type TokenRate = TokenRates;

/**
 * Anthropic prompt-cache multipliers on the base input rate, used when a Claude
 * model has no explicit cache rate. Writes use the 5-minute cache (the only one
 * the Anthropic adapter requests); reads use the standard multiplier, which
 * newer models undercut — those carry an explicit cacheRead below.
 */
export const ANTHROPIC_CACHE_WRITE_MULTIPLIER = 1.25;
export const ANTHROPIC_CACHE_READ_MULTIPLIER = 0.1;
const CLAUDE_MODEL_PREFIX = 'claude-';

export const MODEL_PRICING: Record<string, TokenRate> = {
  // ── Anthropic (published list prices) ──
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-mythos-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25 },
  'claude-mythos-5-1': { input: 10, output: 50, cacheRead: 0.25 },
  'claude-fable-5': { input: 10, output: 50 },
  'claude-mythos-5': { input: 10, output: 50 },
  'claude-opus-5-6': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25 },
  'claude-sonnet-5-6': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },  // prompts up to 100k tokens
  'claude-opus-4-1': { input: 15, output: 75 },
  'claude-opus-4': { input: 5, output: 25 },      // Opus 4.5–4.8
  'claude-sonnet-4': { input: 3, output: 15 },    // Sonnet 4.x
  'claude-haiku-4': { input: 1, output: 5 },      // Haiku 4.x
  'claude-3-7-sonnet': { input: 3, output: 15 },
  'claude-3-5-sonnet': { input: 3, output: 15 },
  'claude-3-5-haiku': { input: 0.8, output: 4 },
  'claude-3-opus': { input: 15, output: 75 },     // retired Claude 3 Opus
  'claude-3-haiku': { input: 0.25, output: 1.25 },
  // ── OpenAI (public list-price estimates; no cached-input rate assumed) ──
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'gpt-4o': { input: 2.5, output: 10 },
  'gpt-4.1-nano': { input: 0.1, output: 0.4 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6 },
  'gpt-4.1': { input: 2, output: 8 },
  'gpt-4-turbo': { input: 10, output: 30 },
  'o3-mini': { input: 1.1, output: 4.4 },
  'o1-mini': { input: 1.1, output: 4.4 },
  // ── Google Gemini (Standard paid tier; output includes thinking tokens) ──
  // Models with prompt-size tiers (e.g. gemini-3.1-pro-preview) are left out:
  // one rate would understate long prompts. Gemini reports no cache writes.
  'gemini-4-carbon': { input: 4, output: 20, cacheRead: 0.2 },
  'gemini-4-neon': { input: 3, output: 15, cacheRead: 0.15 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5, cacheRead: 0.075 },
  'gemini-helium': { input: 1.5, output: 7.5, cacheRead: 0.075 },
  'gemini-3.8-flash': { input: 1.5, output: 7.5, cacheRead: 0.15 },  // rate from 2027-01-01
  'gemini-3.5-flash-lite': { input: 0.3, output: 2.5, cacheRead: 0.03 },
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.5, cacheRead: 0.025 },  // text/image/video input
};

/** True when every rate present is a finite, non-negative number. */
export function validTokenRates(rates: TokenRate): boolean {
  return [rates.input, rates.output, rates.cacheRead, rates.cacheWrite]
    .every(r => r === undefined || (typeof r === 'number' && Number.isFinite(r) && r >= 0));
}

/**
 * Keep a model's published cache rates under an admin price override that
 * leaves the base input rate unchanged (the price editor only saves
 * input/output). A changed input rate drops them, so they are re-derived.
 */
export function inheritCacheRates(configured: TokenRate, builtIn: TokenRate | null): TokenRate {
  if (!builtIn || configured.input !== builtIn.input) return configured;
  return {
    ...configured,
    cacheRead: configured.cacheRead ?? builtIn.cacheRead,
    cacheWrite: configured.cacheWrite ?? builtIn.cacheWrite,
  };
}

/**
 * Fill in missing cache rates. Claude models use Anthropic's published
 * multipliers; any other model prices cached tokens at the full input rate,
 * so a missing rate can overstate spend but never understate it.
 */
export function completeCacheRates(bareId: string, rates: TokenRate): Required<TokenRate> {
  const isClaude = bareId.startsWith(CLAUDE_MODEL_PREFIX);
  return {
    input: rates.input,
    output: rates.output,
    cacheRead: rates.cacheRead ?? (isClaude ? rates.input * ANTHROPIC_CACHE_READ_MULTIPLIER : rates.input),
    cacheWrite: rates.cacheWrite ?? (isClaude ? rates.input * ANTHROPIC_CACHE_WRITE_MULTIPLIER : rates.input),
  };
}

const ALNUM = /[A-Za-z0-9]/;

/** True if `key` appears in `bareId` delimited by non-alphanumeric chars (or ends). */
function tokenBoundaryMatch(bareId: string, key: string): boolean {
  let from = 0;
  for (;;) {
    const idx = bareId.indexOf(key, from);
    if (idx < 0) return false;
    const before = idx === 0 ? '' : bareId[idx - 1];
    const afterIdx = idx + key.length;
    const after = afterIdx >= bareId.length ? '' : bareId[afterIdx];
    if ((before === '' || !ALNUM.test(before)) && (after === '' || !ALNUM.test(after))) return true;
    from = idx + 1;
  }
}

/** Resolve built-in pricing for a bare model id by longest token-boundary match. */
export function lookupModelPricing(bareId: string): TokenRate | null {
  const key = Object.keys(MODEL_PRICING)
    .filter(k => tokenBoundaryMatch(bareId, k))
    .sort((a, b) => b.length - a.length)[0];
  return key ? MODEL_PRICING[key] : null;
}
