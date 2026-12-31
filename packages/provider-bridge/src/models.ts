import type { GatewayConfig, ModelCapabilities, CostEstimate, TokenRates, TokenUsage } from '@agw/types';
import { completeCacheRates, inheritCacheRates, lookupModelPricing, validTokenRates } from './pricing.js';
import { findCompatibleEndpoint } from './compatible.js';

// ══════════════════════════════════════════════
// Model capabilities registry
// ══════════════════════════════════════════════
// Primary source: config.models.capabilities (auto-fetched from APIs + admin edits)
// Fallback: safe defaults (vision: true, tools: true for modern LLMs)

/** Safe defaults for unknown models — assumes modern LLM capabilities. */
const MODEL_DEFAULTS: ModelCapabilities = {
  contextWindow: 128000,
  maxOutputTokens: 8192,
  timeoutMs: 120000,
  costPer1M: null,
  provider: 'unknown',
  supportsVision: true,
  supportsToolCalling: true,
  supportsStreaming: true,
  supportsThinking: false,
  supportsStructuredOutput: false,
};

/**
 * Strip provider prefix from model reference.
 * "kairo-premium/claude-opus-4-7" → "claude-opus-4-7"
 * "anthropic/claude-sonnet-4-6" → "claude-sonnet-4-6"
 * "claude-opus-4-7" → "claude-opus-4-7" (no prefix)
 */
function stripProviderPrefix(modelRef: string): string {
  const slashIdx = modelRef.indexOf('/');
  return slashIdx >= 0 ? modelRef.slice(slashIdx + 1) : modelRef;
}

/**
 * Capabilities of a model on an OpenAI-compatible endpoint, or undefined when
 * the reference is not for one. Only that endpoint's own entry counts: no
 * shared, substring or built-in fallback, so it never inherits another
 * provider's price for the same model id. No entry means no known price.
 */
function compatibleModelCapabilities(modelRef: string, config?: GatewayConfig): ModelCapabilities | undefined {
  const slashIdx = modelRef.indexOf('/');
  if (slashIdx <= 0) return undefined;
  const endpointId = modelRef.slice(0, slashIdx);
  if (!findCompatibleEndpoint(endpointId, config)) return undefined;
  const entry = config?.models?.compatibleCapabilities?.[endpointId]?.[modelRef.slice(slashIdx + 1)];
  return { ...MODEL_DEFAULTS, ...entry, provider: endpointId, costPer1M: entry?.costPer1M ?? null };
}

/**
 * Look up capabilities for a model ID.
 * Priority:
 *   1. config.models.capabilities exact match (by bare model ID)
 *   2. config.models.capabilities substring match
 *   3. Safe defaults
 * Pricing falls back to the built-in pricing table (see pricing.ts) when neither
 * config nor the fetched capabilities supply a cost.
 */
function getModelCapabilities(
  modelRef: string | undefined,
  config?: GatewayConfig,
): ModelCapabilities {
  if (!modelRef) return { ...MODEL_DEFAULTS };

  const compatible = compatibleModelCapabilities(modelRef, config);
  if (compatible) return compatible;

  const bareId = stripProviderPrefix(modelRef);
  const caps = config?.models?.capabilities;
  let result: ModelCapabilities = { ...MODEL_DEFAULTS };

  if (caps) {
    // 1. Exact match
    if (caps[bareId]) {
      result = { ...MODEL_DEFAULTS, ...caps[bareId] };
    } else if (caps[modelRef] && modelRef !== bareId) {
      // 2. Exact match on full ref (backward compat)
      result = { ...MODEL_DEFAULTS, ...caps[modelRef] };
    } else {
      // 3. Substring match — longest match wins
      const key = Object.keys(caps)
        .filter(k => bareId.includes(k) || modelRef.includes(k))
        .sort((a, b) => b.length - a.length)[0];
      if (key) result = { ...MODEL_DEFAULTS, ...caps[key] };
    }
  }

  // Fill cost from the built-in table when config/fetched data didn't supply one.
  const builtIn = lookupModelPricing(bareId);
  result.costPer1M = result.costPer1M ? inheritCacheRates(result.costPer1M, builtIn) : builtIn;

  return result;
}

/**
 * Parse Anthropic /v1/models response into capabilities entries.
 */
function parseAnthropicModels(
  data: { data?: Array<Record<string, unknown>> },
): Record<string, Partial<ModelCapabilities>> {
  const result: Record<string, Partial<ModelCapabilities>> = {};
  for (const m of data.data || []) {
    const id = m.id as string;
    if (!id) continue;

    const caps = m.capabilities as Record<string, Record<string, unknown>> | undefined;
    const isOpus = id.includes('opus');

    result[id] = {
      contextWindow: (m.max_input_tokens as number) || 200000,
      maxOutputTokens: (m.max_tokens as number) || (isOpus ? 16384 : 8192),
      supportsVision: caps?.image_input?.supported === true,
      supportsThinking: caps?.thinking?.supported === true,
      supportsToolCalling: true,
      supportsStreaming: true,
      timeoutMs: isOpus ? 180000 : 120000,
      provider: 'anthropic',
      displayName: (m.display_name as string) || id,
      source: 'auto' as const,
    };
  }
  return result;
}

/**
 * Parse Ollama /api/show response into capabilities entry.
 */
function parseOllamaModel(
  name: string,
  showData: Record<string, unknown>,
): Partial<ModelCapabilities> {
  const ollamaCaps = showData.capabilities as string[] | undefined;
  const modelInfo = showData.model_info as Record<string, unknown> | undefined;

  let contextWindow = 128000;
  if (modelInfo) {
    for (const [k, v] of Object.entries(modelInfo)) {
      if (k.endsWith('.context_length') && typeof v === 'number') {
        contextWindow = v;
        break;
      }
    }
  }

  return {
    contextWindow,
    maxOutputTokens: 8192,
    supportsVision: ollamaCaps?.includes('vision') ?? false,
    supportsToolCalling: ollamaCaps?.includes('tools') ?? false,
    supportsStreaming: true,
    supportsThinking: false,
    timeoutMs: 120000,
    provider: 'ollama',
    displayName: name,
    source: 'auto' as const,
  };
}

/**
 * Merge auto-fetched capabilities into config.
 *
 * Rules:
 *  - source: "manual" → skip entirely (admin owns all fields)
 *  - source: "auto"   → replace with fetched data, but carry forward
 *    costPer1M from existing entry (no provider API returns pricing)
 */
function mergeCapabilities(
  existing: Record<string, Partial<ModelCapabilities>>,
  fetched: Record<string, Partial<ModelCapabilities>>,
): Record<string, Partial<ModelCapabilities>> {
  const merged = { ...existing };
  for (const [id, caps] of Object.entries(fetched)) {
    if (merged[id]?.source === 'manual') continue;
    const existingCost = merged[id]?.costPer1M;
    merged[id] = caps;
    if (existingCost && !caps.costPer1M) merged[id].costPer1M = existingCost;
  }
  return merged;
}

/**
 * Drop one provider's auto-discovered entries that its latest complete model
 * listing no longer includes, such as models from an address the provider no
 * longer points at. Admin-edited (manual) entries and other providers' entries
 * are kept.
 */
function pruneUnlistedCapabilities(
  capabilities: Record<string, Partial<ModelCapabilities>>,
  provider: string,
  listedIds: ReadonlySet<string>,
): Record<string, Partial<ModelCapabilities>> {
  const kept: Record<string, Partial<ModelCapabilities>> = {};
  for (const [id, caps] of Object.entries(capabilities)) {
    const stale = caps.provider === provider && caps.source !== 'manual' && !listedIds.has(id);
    if (!stale) kept[id] = caps;
  }
  return kept;
}

/** A token count usable in a cost calculation: finite and not negative. */
function tokenCount(value: number | undefined): number {
  return Number.isFinite(value) && (value as number) > 0 ? Math.floor(value as number) : 0;
}

/**
 * Token counts made safe to store and price: finite whole numbers, never
 * negative, with the cache categories no larger than the total input.
 */
function normalizeTokenUsage(usage: TokenUsage | undefined): Required<TokenUsage> {
  const inputTokens = tokenCount(usage?.inputTokens);
  const cacheReadTokens = Math.min(tokenCount(usage?.cacheReadTokens), inputTokens);
  const cacheWriteTokens = Math.min(tokenCount(usage?.cacheWriteTokens), inputTokens - cacheReadTokens);
  return { inputTokens, outputTokens: tokenCount(usage?.outputTokens), cacheReadTokens, cacheWriteTokens };
}

/**
 * Every per-token rate for a model, with cache rates filled in, or null when
 * the model has no usable price. An invalid (negative or non-numeric) rate
 * makes the price unknown, never a credit.
 */
function resolveTokenRates(modelId: string, config?: GatewayConfig): Required<TokenRates> | null {
  const rates = getModelCapabilities(modelId, config).costPer1M;
  if (!rates || !validTokenRates(rates)) return null;
  return completeCacheRates(stripProviderPrefix(modelId), rates);
}

/**
 * Rates set for exactly this model reference in the shared capabilities, with
 * cache rates filled in, or null. No bare-id, substring or built-in fallback.
 */
function exactTokenRates(modelRef: string, config?: GatewayConfig): Required<TokenRates> | null {
  const rates = config?.models?.capabilities?.[modelRef]?.costPer1M;
  if (!rates || !validTokenRates(rates)) return null;
  return completeCacheRates(stripProviderPrefix(modelRef), rates);
}

/**
 * Estimate the cost of one call's token usage. `usage.inputTokens` is the total
 * input; cached reads and writes inside it are priced at their own rates.
 * Returns null when the model has no known price (never a fabricated cost).
 */
function estimateUsageCost(
  modelId: string,
  usage: TokenUsage,
  config?: GatewayConfig,
): CostEstimate | null {
  const full = resolveTokenRates(modelId, config);
  if (!full) return null;
  const t = normalizeTokenUsage(usage);
  const uncached = t.inputTokens - t.cacheReadTokens - t.cacheWriteTokens;
  const inputCost = (uncached * full.input + t.cacheReadTokens * full.cacheRead + t.cacheWriteTokens * full.cacheWrite) / 1_000_000;
  const outputCost = (t.outputTokens * full.output) / 1_000_000;
  return { input: inputCost, output: outputCost, total: inputCost + outputCost };
}

/**
 * Estimate cost for uncached token usage on a given model.
 * Returns { input, output, total } in dollars, or null if unknown.
 */
function estimateCost(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
  config?: GatewayConfig,
): CostEstimate | null {
  return estimateUsageCost(modelId, { inputTokens, outputTokens }, config);
}

export {
  MODEL_DEFAULTS,
  getModelCapabilities,
  estimateCost,
  estimateUsageCost,
  normalizeTokenUsage,
  resolveTokenRates,
  exactTokenRates,
  stripProviderPrefix,
  parseAnthropicModels,
  parseOllamaModel,
  mergeCapabilities,
  pruneUnlistedCapabilities,
};
