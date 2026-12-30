/**
 * Where each API-key provider sends requests.
 *
 * One lookup used by chat status, connection tests, model refresh, health
 * checks and image generation, in the same order the chat registry uses
 * (provider-bridge/src/registry.ts), so every feature reaches the same address
 * and the admin page can show it. Choosing the official API on the admin page
 * stores the official address explicitly, so an older address from config or
 * the environment cannot take over again.
 */
import { isIP } from 'node:net';
import type { GatewayConfig } from '@agw/types';

export interface SecretsReader {
  get(namespace: string, key: string): string | undefined;
}

export type KeyedProviderId = 'openai' | 'anthropic';

/** Official API roots; a provider with no saved address uses these. */
export const OFFICIAL_BASE_URLS: Readonly<Record<KeyedProviderId, string>> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
};

const OFFICIAL_HOSTS: Readonly<Record<KeyedProviderId, string>> = {
  openai: 'api.openai.com',
  anthropic: 'api.anthropic.com',
};

/** Environment variables the provider SDKs read when no address is passed. */
const BASE_URL_ENV: Readonly<Record<KeyedProviderId, string>> = {
  openai: 'OPENAI_BASE_URL',
  anthropic: 'ANTHROPIC_BASE_URL',
};

/** Host names (not IPs) where an unencrypted http:// address is acceptable. */
const LOCAL_HOSTNAMES = new Set(['localhost', 'host.docker.internal']);
const LOCAL_HOSTNAME_SUFFIX = '.local';

/** True for loopback and private-network IPv4 addresses (127/8, 10/8, 172.16/12, 192.168/16). */
function isPrivateIpv4(host: string): boolean {
  const [a, b] = host.split('.').map(Number);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Whether http:// is acceptable for this host: this machine or a private network, judged by real IPs. */
function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const ipVersion = isIP(host);
  if (ipVersion === 4) return isPrivateIpv4(host);
  if (ipVersion === 6) return host === '::1';
  return LOCAL_HOSTNAMES.has(host) || host.endsWith(LOCAL_HOSTNAME_SUFFIX);
}

export interface ProviderEndpoint {
  /** Address requests go to (custom address, or the official one). */
  baseUrl: string;
  host: string;
  /** True when requests go to the provider's own official API. */
  official: boolean;
  /** True when a custom address is saved or set, even if it points at the official host. */
  custom: boolean;
}

/** A value still holding an unresolved `${ENV_VAR}` placeholder counts as unset. */
export function usable(value: string | undefined): string {
  return value && !value.startsWith('${') ? value.trim() : '';
}

/**
 * Saved address for a provider, or '' when none is set (official API).
 * Order matches the chat registry: OpenAI reads secrets, then config, then the
 * SDK's environment default; Anthropic reads secrets, then the environment,
 * then config.
 */
export function savedBaseUrl(id: KeyedProviderId, config: GatewayConfig, secrets?: SecretsReader): string {
  const fromSecrets = usable(secrets?.get(`providers.${id}`, 'baseUrl'));
  const fromEnv = usable(process.env[BASE_URL_ENV[id]]);
  const fromConfig = usable(config.providers?.[id]?.baseUrl);
  return id === 'openai'
    ? fromSecrets || fromConfig || fromEnv
    : fromSecrets || fromEnv || fromConfig;
}

/** Value to store for an address chosen on the admin page: '' (official) is stored as the official address. */
export function storedBaseUrl(id: KeyedProviderId, chosen: string): string {
  return chosen.trim() ? chosen.trim() : OFFICIAL_BASE_URLS[id];
}

/** Whether two addresses send requests to the same place ('' meaning the official API). */
export function sameDestination(id: KeyedProviderId, a: string, b: string): boolean {
  return normalizeBaseUrl(describeBaseUrl(id, a).baseUrl) === normalizeBaseUrl(describeBaseUrl(id, b).baseUrl);
}

/** Saved API key for a provider, or ''. */
export function savedApiKey(id: KeyedProviderId, config: GatewayConfig, secrets?: SecretsReader): string {
  return usable(secrets?.get(`providers.${id}`, 'apiKey')) || usable(config.providers?.[id]?.apiKey);
}

export function resolveProviderEndpoint(id: KeyedProviderId, config: GatewayConfig, secrets?: SecretsReader): ProviderEndpoint {
  const custom = savedBaseUrl(id, config, secrets);
  return describeBaseUrl(id, custom);
}

/** Describe an address ('' meaning the official API) without exposing any credentials in it. */
export function describeBaseUrl(id: KeyedProviderId, customBaseUrl: string): ProviderEndpoint {
  const raw = customBaseUrl.trim();
  if (!raw) return { baseUrl: OFFICIAL_BASE_URLS[id], host: OFFICIAL_HOSTS[id], official: true, custom: false };
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    const host = url.hostname.toLowerCase();
    return { baseUrl: stripTrailingSlash(url.toString()), host, official: host === OFFICIAL_HOSTS[id], custom: true };
  } catch {
    return { baseUrl: raw, host: raw, official: false, custom: true };
  }
}

/** Comparable form of an address; '' stays '' (official API). */
export function normalizeBaseUrl(value: string): string {
  const raw = value.trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    return stripTrailingSlash(`${url.protocol}//${url.host.toLowerCase()}${url.pathname}`);
  } catch {
    return stripTrailingSlash(raw);
  }
}

/** Reason a custom address is unacceptable, or null when it is fine ('' is the official API and always fine). */
export function invalidBaseUrlReason(value: string): string | null {
  const raw = value.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'Base URL must be a full address such as https://example.com/v1';
  }
  if (url.protocol === 'http:') {
    if (!isLocalHost(url.hostname)) {
      return 'Base URL must use https:// (http:// is only allowed for this machine or a private network)';
    }
  } else if (url.protocol !== 'https:') {
    return 'Base URL must start with https://';
  }
  if (url.username || url.password) return 'Base URL must not contain a user name or password';
  if (url.search || url.hash) return 'Base URL must not contain query parameters or a fragment';
  return null;
}

export interface CredentialChange {
  apiKey?: string;
  baseUrl?: string;
}

/**
 * Reject saves that could send a key somewhere the admin did not choose:
 * - a new key must come with an explicit address ('' = official API), so it is
 *   never sent to an address left over from an earlier setup;
 * - moving to a different address needs the key entered again.
 */
export function credentialChangeError(id: KeyedProviderId, change: CredentialChange, currentBaseUrl: string): string | null {
  if (change.baseUrl !== undefined) {
    const invalid = invalidBaseUrlReason(change.baseUrl);
    if (invalid) return invalid;
  }
  const newKey = typeof change.apiKey === 'string' && change.apiKey.trim() !== '';
  if (newKey && change.baseUrl === undefined) {
    return 'Choose where the key will be used (official API or a custom Base URL) when saving a key';
  }
  const moving = change.baseUrl !== undefined && !sameDestination(id, change.baseUrl, currentBaseUrl);
  if (moving && !newKey) {
    return 'Enter the API key again when changing the Base URL, so a saved key is not sent to the new address';
  }
  return null;
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}
