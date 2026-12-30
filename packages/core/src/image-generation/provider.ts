/**
 * Resolve the configured image model to a ready provider adapter.
 *
 * The image model reuses the credentials saved for that provider on the
 * Providers page (secrets store first, then config), the same lookup order the
 * chat providers use (see providers/endpoints.ts), so one OpenAI key can
 * serve chat and images and both go to the same address.
 */
import {
  createImageProvider, parseImageModelRef,
  type ImageModelRef, type ImageProvider, type ImageProviderCredentials, type ImageProviderId,
} from '@agw/provider-bridge';
import type { GatewayConfig } from '@agw/types';
import { savedApiKey, savedBaseUrl, type SecretsReader } from '../providers/endpoints.js';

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
  const apiKey = savedApiKey(providerId, config, secrets);
  if (!apiKey) return null;
  const baseUrl = savedBaseUrl(providerId, config, secrets);
  return { apiKey, baseUrl: baseUrl || undefined };
}

/** Provider adapter for `config.model.image`, or null when no image model is set or its provider has no key. */
export function resolveImageProvider(config: GatewayConfig, secrets?: SecretsReader): ResolvedImageProvider | null {
  const ref = parseImageModelRef(config.model?.image);
  if (!ref) return null;
  const credentials = resolveImageCredentials(ref.providerId, config, secrets);
  if (!credentials) return null;
  return { ref, provider: createImageProvider(ref.providerId, credentials) };
}
