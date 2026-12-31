/**
 * Resolve the configured image model to a ready provider adapter.
 *
 * The image model reuses the credentials saved for that provider on the
 * Providers page, the same lookup the chat providers use, so one key serves
 * chat and images. OpenAI reads the secrets store, then config, and honours a
 * custom address (providers/endpoints.ts); Gemini's key lives only in the
 * secrets store and always goes to Google's official API.
 */
import {
  createImageProvider, parseImageModelRef,
  type ImageModelRef, type ImageProvider, type ImageProviderCredentials, type ImageProviderId,
} from '@agw/provider-bridge';
import type { GatewayConfig } from '@agw/types';
import { resolveProviderEndpoint, savedApiKey, savedBaseUrl, type SecretsReader } from '../providers/endpoints.js';
import { savedGeminiKey } from '../providers/gemini.js';

export type { SecretsReader };

export interface ResolvedImageProvider {
  ref: ImageModelRef;
  provider: ImageProvider;
}

export function resolveImageCredentials(
  providerId: ImageProviderId,
  config: GatewayConfig,
  secrets?: SecretsReader,
): ImageProviderCredentials | null {
  if (providerId === 'gemini') {
    const geminiKey = savedGeminiKey(secrets);
    return geminiKey ? { apiKey: geminiKey } : null;
  }
  const apiKey = savedApiKey(providerId, config, secrets);
  if (!apiKey) return null;
  const baseUrl = savedBaseUrl(providerId, config, secrets);
  return { apiKey, baseUrl: baseUrl || undefined };
}

/** True when image requests for this provider go somewhere other than its official API. */
export function usesCustomImageEndpoint(providerId: ImageProviderId, config: GatewayConfig, secrets?: SecretsReader): boolean {
  if (providerId === 'gemini') return false;
  // An explicitly stored official address is not a custom endpoint.
  return !resolveProviderEndpoint(providerId, config, secrets).official;
}

/** Provider adapter for `config.model.image`, or null when no image model is set or its provider has no key. */
export function resolveImageProvider(config: GatewayConfig, secrets?: SecretsReader): ResolvedImageProvider | null {
  const ref = parseImageModelRef(config.model?.image);
  if (!ref) return null;
  const credentials = resolveImageCredentials(ref.providerId, config, secrets);
  if (!credentials) return null;
  return { ref, provider: createImageProvider(ref.providerId, credentials) };
}
