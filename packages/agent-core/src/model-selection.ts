/**
 * Model selection policy shared by routing, the agent loop and `/model`.
 *
 * The selectable set is the configured primary, the fallback chain and the
 * routing fast/powerful models. A conversation may pin one of them in its
 * session metadata; an administrator's force model overrides every choice.
 * `agent.modelChoice` decides who may choose: a pin its owner may no longer
 * set is paused (kept, not applied) until the setting allows it again.
 */

import type { GatewayConfig, ModelChoiceMode } from '@agw/types';
import { DEFAULT_MODEL_CHOICE, MODEL_CHOICE_MODES, MODEL_CHOICE_ROLES_ALL, SESSION_MODEL_CONFIRMED_KEY, SESSION_MODEL_OVERRIDE_KEY } from './constants.js';

/** Whether a provider prefix has credentials; supplied by the host's provider registry. */
export type ProviderAvailability = (prefix: string) => boolean;

/** What decides the model for an ordinary turn, before per-message routing. */
export type ModelSelection =
  | { source: 'forced'; model: string }
  | { source: 'session'; model: string }
  | { source: 'auto'; staleOverride?: string; pausedOverride?: string };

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

/** Who may choose a chat's model; an unknown value reads as the default. */
export function modelChoiceMode(config: GatewayConfig): ModelChoiceMode {
  const mode = config.agent?.modelChoice;
  return (MODEL_CHOICE_MODES as readonly string[]).includes(mode ?? '') ? mode! : DEFAULT_MODEL_CHOICE;
}

/**
 * Whether an account with `role` may choose a model under the workspace
 * setting. The host decides whose role counts (the chat's verified owner, or a
 * linked admin in a group); a missing role never may.
 */
export function roleMayChooseModel(config: GatewayConfig, role: string | null | undefined): boolean {
  if (!role) return false;
  switch (modelChoiceMode(config)) {
    case 'off': return false;
    case 'admin_only': return role === 'admin';
    default: return MODEL_CHOICE_ROLES_ALL.includes(role);
  }
}

/** The administrator's fixed model, when routing is on and a force model is set. */
export function forcedModel(config: GatewayConfig): string | null {
  const routing = config.agent?.routing;
  if (!routing?.enabled) return null;
  const force = routing.forceModel?.trim();
  return force || null;
}

/**
 * Whether a conversation's stored choice counts: `true`, `false` (paused by the
 * model choice setting), or `'if-confirmed'` (a group's: only a choice saved
 * under the current rules counts; see `SESSION_MODEL_CONFIRMED_KEY`).
 */
export type PinRule = boolean | 'if-confirmed';

function readMetadata(metadata: string | null | undefined): Record<string, unknown> | null {
  if (!metadata) return null;
  try {
    const parsed: unknown = JSON.parse(metadata);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function trimmedString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** The model a conversation pinned, read defensively from its metadata JSON. */
export function readModelOverride(metadata: string | null | undefined): string | null {
  return trimmedString(readMetadata(metadata)?.[SESSION_MODEL_OVERRIDE_KEY]);
}

/** Whether the conversation's pinned model was saved under the current rules. */
export function isModelOverrideConfirmed(metadata: string | null | undefined): boolean {
  const meta = readMetadata(metadata);
  const override = trimmedString(meta?.[SESSION_MODEL_OVERRIDE_KEY]);
  return !!override && trimmedString(meta?.[SESSION_MODEL_CONFIRMED_KEY]) === override;
}

/** Store `model` as the conversation's confirmed choice (metadata mutator). */
export function storeModelChoice(meta: Record<string, unknown>, model: string): void {
  meta[SESSION_MODEL_OVERRIDE_KEY] = model;
  meta[SESSION_MODEL_CONFIRMED_KEY] = model;
}

/** Remove the conversation's choice (metadata mutator). */
export function clearModelChoice(meta: Record<string, unknown>): void {
  delete meta[SESSION_MODEL_OVERRIDE_KEY];
  delete meta[SESSION_MODEL_CONFIRMED_KEY];
}

/** Whether a conversation may run on `model` now: configured and its provider reachable. */
export function isModelUsable(model: string, config: GatewayConfig, isProviderAvailable?: ProviderAvailability): boolean {
  return selectableModels(config).includes(model) && isProviderConfigured(model, config, isProviderAvailable);
}

/**
 * The selection for a conversation: forced, its own usable choice, or Auto.
 * A choice that is no longer configured or reachable falls back to Auto but
 * is reported, and stays stored so it applies again once it is available.
 * `pinApplies` is false when the model choice setting no longer lets this
 * chat's choice count (see `roleMayChooseModel`): it is paused the same way.
 * With `'if-confirmed'` an unconfirmed choice is ignored (see `PinRule`).
 */
export function selectModel(
  config: GatewayConfig,
  sessionMetadata: string | null | undefined,
  isProviderAvailable?: ProviderAvailability,
  pinApplies: PinRule = true,
): ModelSelection {
  const forced = forcedModel(config);
  if (forced) return { source: 'forced', model: forced };
  const override = readModelOverride(sessionMetadata);
  if (!override) return { source: 'auto' };
  // An unconfirmed group choice is dormant: it is not this chat's choice at all.
  if (pinApplies === 'if-confirmed' && !isModelOverrideConfirmed(sessionMetadata)) return { source: 'auto' };
  if (!pinApplies) return { source: 'auto', pausedOverride: override };
  if (isModelUsable(override, config, isProviderAvailable)) return { source: 'session', model: override };
  return { source: 'auto', staleOverride: override };
}

/** The model a non-routed task (status, manual compaction) should use for this conversation. */
export function baseModel(selection: ModelSelection, config: GatewayConfig): string {
  return selection.source === 'auto' ? config.model.primary : selection.model;
}
