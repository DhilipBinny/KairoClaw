/**
 * Usage recording at the LLM call boundary.
 *
 * Every LLM call made for a turn, a sub-agent, compaction, memory extraction
 * or model routing goes through a caller built here, so each provider response
 * is recorded exactly once with the billing identity the server resolved —
 * never one supplied in the request.
 */
import type { ChatPurpose, GatewayConfig, ProviderResponse } from '@agw/types';
import type { CallLLMFn } from '@agw/agent-core';
import { estimateUsageCost, getModelCapabilities, normalizeTokenUsage } from '@agw/provider-bridge';
import type { UsageRepository } from '../db/repositories/usage.js';
import { FREE_USAGE_PROVIDERS } from '../constants.js';
import { createModuleLogger } from '../observability/logger.js';

const log = createModuleLogger('usage');

/** Who pays for the calls and what they belong to. */
export interface UsageContext {
  tenantId: string;
  /** Account billed for the calls; unset bills the workspace only. */
  billingUserId?: string;
  /** Persisted session the calls belong to; unset for background work. */
  sessionId?: string;
  /** Purpose recorded when a call does not state its own. */
  defaultPurpose: ChatPurpose;
}

export interface RecordingDependencies {
  /** The underlying provider call (normally the registry's failover call). */
  call: CallLLMFn;
  usage: Pick<UsageRepository, 'record'>;
  config: GatewayConfig;
}

const RECORDING = Symbol('recordingCaller');
type RecordingCaller = CallLLMFn & { [RECORDING]?: true };

/** Provider part of a `provider/model` id. */
export function usageProvider(model: string): string {
  return model.split('/')[0] || 'unknown';
}

/** Local models are free unless an admin has given them a price. */
export function isFreeModel(model: string, config: GatewayConfig): boolean {
  return FREE_USAGE_PROVIDERS.includes(usageProvider(model)) && !getModelCapabilities(model, config).costPer1M;
}

/** What one response cost, and whether that cost is known. */
export function priceResponse(
  model: string,
  response: ProviderResponse,
  config: GatewayConfig,
): { provider: string; costUsd: number; priced: boolean } {
  const provider = usageProvider(model);
  if (isFreeModel(model, config)) return { provider, costUsd: 0, priced: true };
  const usage = normalizeTokenUsage(response.usage);
  // A response without token counts cannot be priced, whatever the model costs.
  if (usage.inputTokens === 0 && usage.outputTokens === 0) return { provider, costUsd: 0, priced: false };
  const estimate = estimateUsageCost(model, usage, config);
  return estimate ? { provider, costUsd: estimate.total, priced: true } : { provider, costUsd: 0, priced: false };
}

/**
 * Wrap a provider call so each successful response is recorded once. A
 * recording failure is logged and never repeats the (already paid) call.
 */
export function createRecordingCaller(deps: RecordingDependencies, context: UsageContext): CallLLMFn {
  if ((deps.call as RecordingCaller)[RECORDING]) {
    throw new Error('Usage is already recorded by this caller; wrapping it again would count calls twice');
  }
  const caller: RecordingCaller = async (args) => {
    const { purpose, ...providerArgs } = args;
    const response = await deps.call(providerArgs);
    await recordResponse(deps, context, purpose ?? context.defaultPurpose, args.model, response);
    return response;
  };
  caller[RECORDING] = true;
  return caller;
}

async function recordResponse(
  deps: RecordingDependencies,
  context: UsageContext,
  operation: ChatPurpose,
  requestedModel: string,
  response: ProviderResponse,
): Promise<void> {
  // After a failover the serving model differs from the requested one; the
  // cost belongs to the provider that did the work.
  const model = response.servedModel || requestedModel;
  try {
    const { provider, costUsd, priced } = priceResponse(model, response, deps.config);
    const tokens = normalizeTokenUsage(response.usage);
    await deps.usage.record({
      tenantId: context.tenantId,
      userId: context.billingUserId,
      sessionId: context.sessionId,
      model,
      provider,
      operation,
      ...tokens,
      costUsd,
      priced,
    });
    if (!priced) log.warn({ model, operation }, 'LLM call recorded without a cost: no price or token usage for this model');
  } catch (e: unknown) {
    log.error({ model, operation, err: e instanceof Error ? e.message : String(e) }, 'Failed to record LLM usage');
  }
}
