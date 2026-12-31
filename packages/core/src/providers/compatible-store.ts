/**
 * Saving and removing OpenAI-compatible endpoints. The endpoint list lives in
 * config.json (`providers.compatible`); each endpoint's base URL and key live
 * in the secrets store, so config.json never holds a key.
 */
import fs from 'node:fs';
import type { CompatibleEndpointConfig, GatewayConfig } from '@agw/types';
import { compatibleSecretsNamespace } from '@agw/provider-bridge';
import type { SecretsStore } from '../secrets/store.js';
import { atomicWriteJson, configFilePath } from '../routes/utils.js';
import { createModuleLogger } from '../observability/logger.js';
import { describeBaseUrl } from './endpoints.js';

const log = createModuleLogger('system');

/** What the admin page shows for an endpoint (never the key). */
export interface CompatibleEndpointSummary extends CompatibleEndpointConfig {
  host: string;
  baseUrl: string;
  hasApiKey: boolean;
  modelCount: number;
}

interface RawConfig {
  providers?: { compatible?: CompatibleEndpointConfig[] } & Record<string, unknown>;
  models?: { compatibleCapabilities?: Record<string, unknown> } & Record<string, unknown>;
}

/** Apply `change` to config.json; false when the file could not be written (nothing changed). */
function updateConfigFile(config: GatewayConfig, change: (raw: RawConfig) => void): boolean {
  const configPath = configFilePath(config);
  if (!configPath) return true;
  try {
    const raw = (fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {}) as RawConfig;
    change(raw);
    atomicWriteJson(configPath, raw);
    return true;
  } catch (e) {
    log.error({ err: e instanceof Error ? e.message : String(e) }, 'Failed to update OpenAI-compatible endpoints in config.json');
    return false;
  }
}

/**
 * Add or replace an endpoint entry in config.json and in memory, in one write.
 * `clearModels` also forgets its discovered models and prices (its address now
 * points at another service).
 */
export function saveEndpointConfig(config: GatewayConfig, endpoint: CompatibleEndpointConfig, clearModels = false): boolean {
  const upsert = (list: CompatibleEndpointConfig[] = []) => [...list.filter(e => e.id !== endpoint.id), endpoint];
  const written = updateConfigFile(config, raw => {
    raw.providers ??= {};
    raw.providers.compatible = upsert(raw.providers.compatible);
    if (clearModels && raw.models?.compatibleCapabilities) delete raw.models.compatibleCapabilities[endpoint.id];
  });
  if (!written) return false;
  config.providers.compatible = upsert(config.providers.compatible);
  if (clearModels && config.models?.compatibleCapabilities) delete config.models.compatibleCapabilities[endpoint.id];
  return true;
}

/** Remove an endpoint and its discovered models from config.json and memory, then its secrets. */
export function removeEndpoint(config: GatewayConfig, secrets: SecretsStore, endpointId: string): boolean {
  const written = updateConfigFile(config, raw => {
    if (raw.providers?.compatible) raw.providers.compatible = raw.providers.compatible.filter(e => e.id !== endpointId);
    if (raw.models?.compatibleCapabilities) delete raw.models.compatibleCapabilities[endpointId];
  });
  if (!written) return false;
  config.providers.compatible = (config.providers.compatible ?? []).filter(e => e.id !== endpointId);
  if (config.models?.compatibleCapabilities) delete config.models.compatibleCapabilities[endpointId];
  secrets.deleteNamespace(compatibleSecretsNamespace(endpointId));
  return true;
}

/** True when shared model names already start with `<endpointId>/`, so the id would make them ambiguous. */
export function endpointIdCollides(config: GatewayConfig, endpointId: string): boolean {
  const prefix = `${endpointId}/`;
  return Object.keys(config.models?.capabilities ?? {}).some(key => key.startsWith(prefix));
}

/** Save an endpoint's address and key together; no key (keyless endpoint) removes any stored one. */
export function saveEndpointSecrets(secrets: SecretsStore, endpointId: string, baseUrl: string, apiKey: string | undefined): void {
  secrets.setAll(compatibleSecretsNamespace(endpointId), { baseUrl, apiKey: apiKey ?? '' });
}

export function endpointSummary(
  endpoint: CompatibleEndpointConfig,
  secrets: SecretsStore,
  config: GatewayConfig,
): CompatibleEndpointSummary {
  const namespace = compatibleSecretsNamespace(endpoint.id);
  const described = describeBaseUrl('openai', secrets.get(namespace, 'baseUrl') ?? '');
  return {
    ...endpoint,
    host: described.custom ? described.host : '',
    baseUrl: described.custom ? described.baseUrl : '',
    hasApiKey: secrets.hasKey(namespace, 'apiKey'),
    modelCount: Object.keys(config.models?.compatibleCapabilities?.[endpoint.id] ?? {}).length,
  };
}
