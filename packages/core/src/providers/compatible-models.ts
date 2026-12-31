/**
 * Model discovery for OpenAI-compatible endpoints (GET <baseUrl>/models).
 */
import type { GatewayConfig, ModelCapabilities } from '@agw/types';
import { compatibleSecretsNamespace, findCompatibleEndpoint, isOpenAIImageModelId } from '@agw/provider-bridge';
import type { SecretsStore } from '../secrets/store.js';
import { createModuleLogger } from '../observability/logger.js';
import { COMPATIBLE_MODELS_MAX, COMPATIBLE_REQUEST_TIMEOUT_MS } from '../constants.js';

const log = createModuleLogger('system');

type CapabilityMap = Record<string, Partial<ModelCapabilities>>;

/**
 * Chat model ids an endpoint lists. Redirects are refused so the key is never
 * sent to an address the admin did not enter. Throws on a failed request.
 */
export async function fetchCompatibleModelIds(baseUrl: string, apiKey?: string): Promise<string[]> {
  const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const resp = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(COMPATIBLE_REQUEST_TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json() as { data?: Array<{ id?: unknown }> };
  return (data.data ?? [])
    .map(m => m.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0 && !isOpenAIImageModelId(id))
    .slice(0, COMPATIBLE_MODELS_MAX);
}

/**
 * Where a model's capability entry lives: compatible endpoint models in their
 * endpoint's own map (keyed by model id), every other model in the shared map.
 */
export function capabilityLocation(
  models: { capabilities?: CapabilityMap; compatibleCapabilities?: Record<string, CapabilityMap> },
  modelRef: string,
  config: GatewayConfig,
): { map: CapabilityMap; key: string } {
  const slash = modelRef.indexOf('/');
  const endpointId = slash > 0 ? modelRef.slice(0, slash) : '';
  if (endpointId && findCompatibleEndpoint(endpointId, config)) {
    models.compatibleCapabilities ??= {};
    return { map: (models.compatibleCapabilities[endpointId] ??= {}), key: modelRef.slice(slash + 1) };
  }
  return { map: (models.capabilities ??= {}), key: modelRef };
}

/** Every capability entry for display: compatible endpoint models appear under their full `<id>/<model>` ref. */
export function displayCapabilities(config: GatewayConfig): CapabilityMap {
  const all: CapabilityMap = { ...(config.models?.capabilities ?? {}) };
  for (const [endpointId, models] of Object.entries(config.models?.compatibleCapabilities ?? {})) {
    if (!findCompatibleEndpoint(endpointId, config)) continue;
    for (const [id, entry] of Object.entries(models)) all[`${endpointId}/${id}`] = entry;
  }
  return all;
}

/** Capability entries for discovered models; they carry no price (unknown until an admin sets one). */
export function compatibleModelEntries(endpointId: string, modelIds: string[]): CapabilityMap {
  const entries: CapabilityMap = {};
  for (const id of modelIds) {
    entries[id] = {
      provider: endpointId,
      displayName: id,
      supportsVision: true,
      supportsToolCalling: true,
      supportsStreaming: true,
      source: 'auto',
    };
  }
  return entries;
}

/** Discovered models for every saved endpoint, by endpoint id. Endpoints that fail are skipped. */
export async function fetchAllCompatibleModels(
  config: GatewayConfig,
  secretsStore?: SecretsStore,
): Promise<Record<string, CapabilityMap>> {
  const result: Record<string, CapabilityMap> = {};
  for (const endpoint of config.providers?.compatible ?? []) {
    const namespace = compatibleSecretsNamespace(endpoint.id);
    const baseUrl = secretsStore?.get(namespace, 'baseUrl');
    if (!baseUrl) continue;
    try {
      const ids = await fetchCompatibleModelIds(baseUrl, secretsStore?.get(namespace, 'apiKey'));
      result[endpoint.id] = compatibleModelEntries(endpoint.id, ids);
      log.info({ endpoint: endpoint.id, count: ids.length }, 'Fetched OpenAI-compatible model list');
    } catch (e) {
      log.warn({ endpoint: endpoint.id, err: (e as Error).message }, 'Failed to fetch OpenAI-compatible models');
    }
  }
  return result;
}
