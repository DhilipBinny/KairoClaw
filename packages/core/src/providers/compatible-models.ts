/**
 * Model discovery for OpenAI-compatible endpoints (GET <baseUrl>/models).
 */
import type { GatewayConfig, ModelCapabilities } from '@agw/types';
import { compatibleSecretsNamespace, findCompatibleEndpoint, isOpenAIImageModelId } from '@agw/provider-bridge';
import type { SecretsStore } from '../secrets/store.js';
import { createModuleLogger } from '../observability/logger.js';
import { COMPATIBLE_MODELS_MAX, COMPATIBLE_REQUEST_TIMEOUT_MS, RESERVED_PROVIDER_IDS } from '../constants.js';

const log = createModuleLogger('system');

type CapabilityMap = Record<string, Partial<ModelCapabilities>>;

/** Provider a shared model is listed under when its entry names no built-in provider. */
const DEFAULT_SHARED_PROVIDER = 'openai';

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

/** The endpoint id a model reference starts with, when it names a current endpoint. */
function endpointPrefix(modelRef: string, config: GatewayConfig): string | undefined {
  const slash = modelRef.indexOf('/');
  const id = slash > 0 ? modelRef.slice(0, slash) : '';
  return id && findCompatibleEndpoint(id, config) ? id : undefined;
}

/**
 * The provider a shared entry is listed under when its own model id starts with
 * an endpoint id (a custom-address OpenAI setup can list such ids). Listing it
 * as `<provider>/<id>` keeps it apart from the endpoint's `<id>/<model>` refs.
 */
function sharedListingProvider(key: string, entry: Partial<ModelCapabilities>, config: GatewayConfig): string | undefined {
  if (!endpointPrefix(key, config)) return undefined;
  const provider = typeof entry.provider === 'string' ? entry.provider : '';
  return RESERVED_PROVIDER_IDS.includes(provider) ? provider : DEFAULT_SHARED_PROVIDER;
}

/**
 * Where a model's capability entry lives: compatible endpoint models in their
 * endpoint's own map (keyed by model id), every other model in the shared map.
 * `provider` is the built-in provider an edit came from, when known; a model of
 * a built-in provider is never filed under an endpoint, even when its id starts
 * with one.
 */
export function capabilityLocation(
  models: { capabilities?: CapabilityMap; compatibleCapabilities?: Record<string, CapabilityMap> },
  modelRef: string,
  config: GatewayConfig,
  provider?: string,
): { map: CapabilityMap; key: string } {
  const shared = (models.capabilities ??= {});
  const slash = modelRef.indexOf('/');
  const head = slash > 0 ? modelRef.slice(0, slash) : '';
  const rest = modelRef.slice(slash + 1);
  // `openai/<endpoint>/<model>` is how such a shared entry is listed.
  if (RESERVED_PROVIDER_IDS.includes(head) && endpointPrefix(rest, config)) return { map: shared, key: rest };
  if (provider && RESERVED_PROVIDER_IDS.includes(provider)) return { map: shared, key: modelRef };
  const endpointId = endpointPrefix(modelRef, config);
  if (endpointId) {
    models.compatibleCapabilities ??= {};
    return { map: (models.compatibleCapabilities[endpointId] ??= {}), key: rest };
  }
  return { map: shared, key: modelRef };
}

/**
 * Every capability entry for display, each under a distinct ref: compatible
 * endpoint models as `<id>/<model>`, and shared entries whose id starts with an
 * endpoint id as `<provider>/<id>`.
 */
export function displayCapabilities(config: GatewayConfig): CapabilityMap {
  const all: CapabilityMap = {};
  for (const [key, entry] of Object.entries(config.models?.capabilities ?? {})) {
    const provider = sharedListingProvider(key, entry, config);
    all[provider ? `${provider}/${key}` : key] = entry;
  }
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
