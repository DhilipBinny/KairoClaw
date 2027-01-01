/**
 * Model Router — hybrid intelligent model selection.
 *
 * Two-stage classification:
 *   Stage 1 (rules): Instant, free — catches ~70% of messages
 *   Stage 2 (Haiku LLM): ~200ms, ~$0.00008 — classifies the ambiguous ~30%
 *
 * Picks the cheapest model that can handle each message well:
 *   - fast (Haiku): greetings, acknowledgments, simple questions
 *   - standard (Sonnet): tool use, analysis, drafting
 *   - powerful (Opus): deep reasoning, architecture, complex planning
 */

import type { InboundMessage, GatewayConfig, ChatArgs, ProviderResponse, RoutingConfig } from '@agw/types';
import type { AgwLogger } from '@agw/types';
import { noopLogger } from '@agw/types';

// ── Logger (module-level setter) ─────────────────────────────
let log: AgwLogger = noopLogger;

export function setRouterLogger(logger: AgwLogger): void {
  log = logger;
}

const PATTERN_MATCH_MAX_CHARS = 500;
const _regexCache = new Map<string, RegExp | null>();
function getCachedRegex(pattern: string): RegExp | null {
  if (_regexCache.has(pattern)) return _regexCache.get(pattern)!;
  try {
    const re = new RegExp(pattern, 'i');
    _regexCache.set(pattern, re);
    return re;
  } catch {
    _regexCache.set(pattern, null);
    return null;
  }
}

// ─── Types ─────────────────────────────────────────────────

export type RoutingTier = 'fast' | 'standard' | 'powerful' | 'forced';

export interface RoutingResult {
  /** Selected model ID (e.g., "anthropic/claude-haiku-4-5-20251001"). */
  model: string;
  /** Tier classification. */
  tier: RoutingTier;
  /** Human-readable reason for the routing decision. */
  reason: string;
  /** Which stage decided: 'rule', 'llm', 'force', or 'default'. */
  stage: 'rule' | 'llm' | 'force' | 'default';
}

// ─── Constants ─────────────────────────────────────────────

/** Greetings and conversation closers — always the fast tier. */
const GREETING_PATTERN = /^(hi|hello|hey|hola|salaam|marhaba|good\s*(morning|afternoon|evening|night)|thanks|thank\s*you|bye|goodbye|see\s*ya|cheers|👋|🙏|❤️|😊|🎉|💯)\s*[!.?]*$/i;

/**
 * Replies that answer the assistant and keep the current task going ("yes",
 * "go ahead", "no" to a proposed step). They stay on the previous turn's tier
 * instead of dropping a complex task onto the fast model.
 */
const CONTINUATION_PATTERN = /^(ok|okay|sure|yes|yeah|yep|yup|no|nope|go\s*ahead|continue|proceed|do\s*it|please\s*do|carry\s*on|next|sounds\s*good|👍)\s*[!.?]*$/i;

/** Tiers a continuation may inherit. `fast` is the default anyway; `forced` is never inherited. */
const INHERITABLE_TIERS = new Set<RoutingTier>(['standard', 'powerful']);

/** User model override prefix pattern. */
const MODEL_OVERRIDE_PATTERN = /^@(haiku|sonnet|opus)\s+/i;

/** Imperative action verbs that indicate a real task, not a casual short message. */
const IMPERATIVE_RE = /^(translate|summarize|summarise|explain|analyze|analyse|compare|create|write|generate|build|implement|design|fix|debug|refactor|review|research|find|search|calculate|convert|extract|list|describe|outline)\b/i;

// ─── Stage 1: Rule-Based Classification ────────────────────

/**
 * Classify a message using deterministic rules.
 * Returns null if no rule matched (ambiguous → needs Stage 2).
 */
export function classifyByRules(
  text: string,
  inbound: InboundMessage,
  routing: RoutingConfig,
  previousTier?: RoutingTier,
): { tier: 'fast' | 'standard' | 'powerful'; reason: string } | null {
  // ── User overrides (@haiku, @sonnet, @opus prefix) ──
  const overrideMatch = text.match(MODEL_OVERRIDE_PATTERN);
  if (overrideMatch) {
    const tier = overrideMatch[1]!.toLowerCase();
    if (tier === 'opus') return { tier: 'powerful', reason: 'user override @opus' };
    if (tier === 'haiku') return { tier: 'fast', reason: 'user override @haiku' };
    return { tier: 'standard', reason: 'user override @sonnet' };
  }

  // ── Images → standard (vision quality matters) ──
  // A quoted message's image is seen by the model just like an attached one.
  if ((inbound.images?.length ?? 0) + (inbound.replyContext?.images?.length ?? 0) > 0) {
    return { tier: 'standard', reason: 'has images' };
  }

  // ── Admin opus patterns (cached regex, input limited to prevent ReDoS) ──
  const limitedText = text.slice(0, PATTERN_MATCH_MAX_CHARS);
  if (routing.opusPatterns) {
    for (const pattern of routing.opusPatterns) {
      const re = getCachedRegex(pattern);
      if (re && re.test(limitedText)) {
        return { tier: 'powerful', reason: `opus pattern: ${pattern}` };
      }
    }
  }

  // ── Admin haiku patterns ──
  if (routing.haikuPatterns) {
    for (const pattern of routing.haikuPatterns) {
      const re = getCachedRegex(pattern);
      if (re && re.test(limitedText)) {
        return { tier: 'fast', reason: `haiku pattern: ${pattern}` };
      }
    }
  }

  // ── Continuations keep the task's tier; otherwise they are acknowledgments → fast ──
  if (CONTINUATION_PATTERN.test(text)) {
    if (previousTier && INHERITABLE_TIERS.has(previousTier)) {
      return { tier: previousTier as 'standard' | 'powerful', reason: `continuation of ${previousTier} task` };
    }
    return { tier: 'fast', reason: 'greeting/acknowledgment' };
  }

  // ── Greetings and closers → fast ──
  if (GREETING_PATTERN.test(text)) {
    return { tier: 'fast', reason: 'greeting/acknowledgment' };
  }

  // ── Short messages without question marks or imperative verbs → fast ──
  const threshold = routing.shortMessageThreshold ?? 50;
  if (text.length < threshold && !text.includes('?')) {
    if (!IMPERATIVE_RE.test(text.trim())) {
      return { tier: 'fast', reason: 'short message' };
    }
  }

  // No rule matched → ambiguous
  return null;
}

// ─── Stage 2: LLM Classifier ──────────────────────────────

/**
 * Ask Haiku to classify a message as SIMPLE, STANDARD, or COMPLEX.
 * Returns null if classification failed (caller falls back to default).
 */
export async function classifyByLLM(
  text: string,
  callLLM: (args: ChatArgs) => Promise<ProviderResponse>,
  classifierModel: string,
): Promise<{ tier: 'fast' | 'standard' | 'powerful'; reason: string } | null> {
  try {
    const response = await callLLM({
      purpose: 'routing',
      messages: [{
        role: 'user',
        content: `Classify this user message for an AI assistant:

<message>
${text.slice(0, 500)}
</message>

Guidelines:
- SIMPLE: greetings, yes/no, short factual questions, translations, acknowledgments, simple lookups, anything a fast cheap model handles well
- STANDARD: needs tool usage (file operations, web search, calculations), multi-step tasks, document drafting, data analysis, moderate reasoning
- COMPLEX: requires deep reasoning, architecture design, comparing multiple documents, long-form strategic planning, novel problem-solving

Reply with ONE word only: SIMPLE, STANDARD, or COMPLEX.`,
      }],
      model: classifierModel,
      systemPrompt: 'You are a message complexity classifier. Respond with exactly one word: SIMPLE, STANDARD, or COMPLEX. Nothing else.',
    });

    const word = (response.text || '').trim().toUpperCase();
    if (word === 'SIMPLE' || word.startsWith('SIMPLE')) {
      return { tier: 'fast', reason: 'LLM classified as SIMPLE' };
    }
    if (word === 'COMPLEX' || word.startsWith('COMPLEX')) {
      return { tier: 'powerful', reason: 'LLM classified as COMPLEX' };
    }
    if (word === 'STANDARD' || word.startsWith('STANDARD')) {
      return { tier: 'standard', reason: 'LLM classified as STANDARD' };
    }

    // Unexpected response → null (fall through to default)
    log.debug({ response: word, classifierModel }, 'Router: unexpected LLM classifier response');
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn({ err: msg, classifierModel }, 'Router: LLM classifier failed');
    return null;
  }
}

// ─── Model Resolution ──────────────────────────────────────

/**
 * Check if the provider for a model ID is available.
 * Model IDs follow the "provider/model-name" convention.
 *
 * Uses isProviderAvailable (from ProviderRegistry) when available — covers all
 * 3 credential sources: SecretsStore, env vars, and direct config.
 * Falls back to checking config.providers directly (covers env var + direct config).
 * Returns true for unknown providers — let callWithFailover handle them.
 */
function isProviderConfigured(
  modelId: string,
  config: GatewayConfig,
  isProviderAvailable?: (prefix: string) => boolean,
): boolean {
  const provider = modelId.split('/')[0];
  if (!provider) return true;

  // Preferred: ProviderRegistry already resolved all 3 credential sources
  if (isProviderAvailable) return isProviderAvailable(provider);

  // Fallback: check config directly (covers env var + direct config, not SecretsStore)
  const providers = config.providers;
  switch (provider) {
    case 'anthropic':
      return !!(providers.anthropic?.apiKey?.trim() || providers.anthropic?.apiKeyFile?.trim());
    case 'openai':
      return !!(providers.openai?.apiKey?.trim() || providers.openai?.apiKeyFile?.trim() || providers.openai?.baseUrl?.trim());
    case 'ollama':
      return !!(providers.ollama?.baseUrl?.trim());
    default:
      return true;
  }
}

/**
 * Resolve model ID for a tier.
 * Uses the configured fast/powerful model if set AND its provider is available.
 * Falls back to primary model in all other cases — no hardcoded Anthropic defaults.
 */
function resolveModelForTier(
  tier: 'fast' | 'standard' | 'powerful',
  routing: RoutingConfig,
  config: GatewayConfig,
  isProviderAvailable?: (prefix: string) => boolean,
): string {
  const primary = config.model.primary;
  switch (tier) {
    case 'fast': {
      const fast = routing.fastModel?.trim();
      if (fast && isProviderConfigured(fast, config, isProviderAvailable)) return fast;
      return primary;
    }
    case 'powerful': {
      const powerful = routing.powerfulModel?.trim();
      if (powerful && isProviderConfigured(powerful, config, isProviderAvailable)) return powerful;
      return primary;
    }
    case 'standard':
    default:
      return primary;
  }
}

// ─── Main Router ───────────────────────────────────────────

/**
 * Strip the @model override prefix from message text.
 * Returns the cleaned text (without the prefix).
 */
export function stripModelOverride(text: string): string {
  return text.replace(MODEL_OVERRIDE_PATTERN, '');
}

/**
 * Route an incoming message to the appropriate model tier.
 *
 * Flow:
 *   1. Routing disabled? → primary model
 *   2. Force model set? → that model
 *   3. Stage 1: rules → instant, free
 *   4. Stage 2: Haiku classifier → 200ms, ~$0.00008 (if enabled + ambiguous)
 *   5. Default → primary model (Sonnet)
 */
export async function routeModel(
  inbound: InboundMessage,
  callLLM: (args: ChatArgs) => Promise<ProviderResponse>,
  config: GatewayConfig,
  isProviderAvailable?: (prefix: string) => boolean,
  previousTier?: RoutingTier,
): Promise<RoutingResult> {
  const routing = config.agent?.routing;
  const primaryModel = config.model.primary;

  // ── Not enabled → always primary ──
  if (!routing?.enabled) {
    return { model: primaryModel, tier: 'standard', reason: 'routing disabled', stage: 'default' };
  }

  // ── Force model override → bypass all routing ──
  const forceModel = routing.forceModel;
  if (forceModel && forceModel.trim()) {
    return { model: forceModel, tier: 'forced', reason: 'force override', stage: 'force' };
  }

  const text = inbound.text.trim();

  // ── Stage 1: Rules ──
  const ruleResult = classifyByRules(text, inbound, routing, previousTier);
  if (ruleResult) {
    const model = resolveModelForTier(ruleResult.tier, routing, config, isProviderAvailable);
    return { model, tier: ruleResult.tier, reason: ruleResult.reason, stage: 'rule' };
  }

  // ── Stage 2: LLM Classifier (if enabled) ──
  if (routing.llmClassifier !== false) {
    // Use fast model if configured and its provider is available; otherwise primary
    const fast = routing.fastModel?.trim();
    const classifierModel = (fast && isProviderConfigured(fast, config, isProviderAvailable))
      ? fast
      : primaryModel;

    const llmResult = await classifyByLLM(text, callLLM, classifierModel);
    if (llmResult) {
      const model = resolveModelForTier(llmResult.tier, routing, config, isProviderAvailable);
      return { model, tier: llmResult.tier, reason: llmResult.reason, stage: 'llm' };
    }
  }

  // ── Default → standard ──
  return { model: primaryModel, tier: 'standard', reason: 'no rule matched, classifier skipped or failed', stage: 'default' };
}
