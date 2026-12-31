/**
 * OpenAI-compatible endpoints (NVIDIA, OpenRouter, vLLM...): each configured
 * endpoint is its own provider, referenced as `<endpointId>/<model>`.
 */
import type { CompatibleEndpointConfig, GatewayConfig } from '@agw/types';

/** Secrets-store namespace prefix; each endpoint stores `{ apiKey, baseUrl }` under `<prefix>.<id>`. */
export const COMPATIBLE_SECRETS_NAMESPACE = 'providers.compatible';

/** Sent as the bearer token to endpoints that need no key (the SDK requires one). */
export const KEYLESS_API_KEY = 'no-key';

/** Secrets namespace holding one endpoint's key and base URL. */
export function compatibleSecretsNamespace(endpointId: string): string {
  return `${COMPATIBLE_SECRETS_NAMESPACE}.${endpointId}`;
}

/** The configured endpoint with this id, if any. */
export function findCompatibleEndpoint(
  endpointId: string,
  config: GatewayConfig | undefined,
): CompatibleEndpointConfig | undefined {
  return config?.providers?.compatible?.find(e => e.id === endpointId);
}
