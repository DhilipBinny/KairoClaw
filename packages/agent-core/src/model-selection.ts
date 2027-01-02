/**
 * Model selection policy shared by routing, the agent loop and `/model`.
 *
 * The selectable set is the configured primary, the fallback chain and the
 * routing fast/powerful models. A conversation may pin one of them in its
 * session metadata; an administrator's force model overrides every choice.
 */

import type { GatewayConfig } from '@agw/types';
import { SESSION_MODEL_OVERRIDE_KEY } from './constants.js';

/** Whether a provider prefix has credentials; supplied by the host's provider registry. */
export type ProviderAvailability = (prefix: string) => boolean;

/** What decides the model for an ordinary turn, before per-message routing. */
export type ModelSelection =
  | { source: 'forced'; model: string }
  | { source: 'session'; model: string }
  | { source: 'auto'; staleOverride?: string };

/**
 * Whether the provider for a `provider/model` ID can be called.
 *
 * Uses the registry when supplied (it covers stored, env and config keys);
 * otherwise checks the config for the built-in providers. Unknown providers
 * count as available and are left to provider failover.
 */
export function isProviderConfigured(
  modelId: string,
  config: GatewayConfig,
  isProviderAvailable?: ProviderAvailability,
): boolean {
  const provider = modelId.split('/')[0];
  if (!provider) return true;
  if (isProviderAvailable) return isProviderAvailable(provider);
  const providers = config.providers;
  switch (provider) {
    case 'anthropic':
      return !!(providers?.anthropic?.apiKey?.trim() || providers?.anthropic?.apiKeyFile?.trim());
    case 'openai':
      return !!(providers?.openai?.apiKey?.trim() || providers?.openai?.apiKeyFile?.trim() || providers?.openai?.baseUrl?.trim());
    case 'ollama':
      return !!(providers?.ollama?.baseUrl?.trim());
    default:
      return true;
  }
}

/** Configured chat models a conversation may choose, in config order without duplicates. */
export function selectableModels(config: GatewayConfig): string[] {
  const routing = config.agent?.routing;
  // Same effective chain as provider failover: the array when set, else the single fallback.
  const chain = config.model?.fallbackChain?.length
    ? config.model.fallbackChain
    : config.model?.fallback ? [config.model.fallback] : [];
  const candidates = [
    config.model?.primary,
    ...chain,
    routing?.fastModel,
    routing?.powerfulModel,
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const id = typeof candidate === 'string' ? candidate.trim() : '';
    if (id) seen.add(id);
  }
  return [...seen];
}

/** The administrator's fixed model, when routing is on and a force model is set. */
export function forcedModel(config: GatewayConfig): string | null {
  const routing = config.agent?.routing;
  if (!routing?.enabled) return null;
  const force = routing.forceModel?.trim();
  return force || null;
}

/** The model a conversation pinned, read defensively from its metadata JSON. */
export function readModelOverride(metadata: string | null | undefined): string | null {
  if (!metadata) return null;
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (!parsed || typeof parsed !== 'object') return null;
    const value = (parsed as Record<string, unknown>)[SESSION_MODEL_OVERRIDE_KEY];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

/** Whether a conversation may run on `model` now: configured and its provider reachable. */
export function isModelUsable(model: string, config: GatewayConfig, isProviderAvailable?: ProviderAvailability): boolean {
  return selectableModels(config).includes(model) && isProviderConfigured(model, config, isProviderAvailable);
}

/**
 * The selection for a conversation: forced, its own usable choice, or Auto.
 * A choice that is no longer configured or reachable falls back to Auto but
 * is reported, and stays stored so it applies again once it is available.
 */
export function selectModel(
  config: GatewayConfig,
  sessionMetadata: string | null | undefined,
  isProviderAvailable?: ProviderAvailability,
): ModelSelection {
  const forced = forcedModel(config);
  if (forced) return { source: 'forced', model: forced };
  const override = readModelOverride(sessionMetadata);
  if (!override) return { source: 'auto' };
  if (isModelUsable(override, config, isProviderAvailable)) return { source: 'session', model: override };
  return { source: 'auto', staleOverride: override };
}

/** The model a non-routed task (status, manual compaction) should use for this conversation. */
export function baseModel(selection: ModelSelection, config: GatewayConfig): string {
  return selection.source === 'auto' ? config.model.primary : selection.model;
}
