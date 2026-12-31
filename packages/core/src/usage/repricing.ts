/**
 * Pricing calls that were recorded without a cost, once a price is known.
 *
 * Calls are stored with their token counts even when the model has no price,
 * so an admin can price them later at the rates configured now. The result is
 * an estimate: it uses today's rates, not the ones in force at the time.
 */
import type { GatewayConfig, TokenRates } from '@agw/types';
import { exactTokenRates, findCompatibleEndpoint, resolveTokenRates } from '@agw/provider-bridge';
import type { UsageRepository } from '../db/repositories/usage.js';
import { isFreeModel, usageProvider } from './recording.js';
import { RESERVED_PROVIDER_IDS } from '../constants.js';

const FREE_RATES: Required<TokenRates> = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export interface RepricingResult {
  /** Calls given a cost. */
  priced: number;
  /** Calls still without a cost. */
  remaining: number;
  /** Models whose calls could be priced once the model has a price. */
  modelsNeedingPrice: string[];
  /** Calls recorded without token counts, which no price can fix. */
  withoutTokens: number;
}

/**
 * Today's rates for a model's past calls, or null. A model from an unfamiliar
 * provider (such as an OpenAI-compatible endpoint since removed) uses only a
 * price set for its exact name; otherwise the same model id would pick up
 * another provider's rates.
 */
function ratesFor(model: string, config: GatewayConfig): Required<TokenRates> | null {
  if (isFreeModel(model, config)) return FREE_RATES;
  const provider = usageProvider(model);
  const familiar = !model.includes('/') || RESERVED_PROVIDER_IDS.includes(provider) || !!findCompatibleEndpoint(provider, config);
  return familiar ? resolveTokenRates(model, config) : exactTokenRates(model, config);
}

/** Price every unpriced chat call whose model now has a price. One update per model. */
export async function priceUnpricedUsage(
  usage: Pick<UsageRepository, 'unpricedModels' | 'priceUnpricedCalls'>,
  config: GatewayConfig,
  tenantId: string,
): Promise<RepricingResult> {
  let priced = 0;
  for (const { model } of await usage.unpricedModels(tenantId)) {
    const rates = ratesFor(model, config);
    if (rates) priced += await usage.priceUnpricedCalls(tenantId, model, rates);
  }
  const left = await usage.unpricedModels(tenantId);
  return {
    priced,
    remaining: left.reduce((sum, m) => sum + m.requests, 0),
    modelsNeedingPrice: left.filter(m => m.withTokens > 0).map(m => m.model),
    withoutTokens: left.reduce((sum, m) => sum + m.requests - m.withTokens, 0),
  };
}
