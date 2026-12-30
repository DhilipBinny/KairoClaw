/**
 * Resolve the configured image model to a ready provider adapter.
 *
 * The image model reuses the credentials saved for that provider on the
 * Providers page (secrets store first, then config), the same lookup order the
 * chat providers use, so one OpenAI key can serve chat and images.
 */
import {
  createImageProvider, parseImageModelRef,
  type ImageModelRef, type ImageProvider, type ImageProviderCredentials, type ImageProviderId,
} from '@agw/provider-bridge';
import type { GatewayConfig } from '@agw/types';

export interface SecretsReader {
  get(namespace: string, key: string): string | undefined;
}

export interface ResolvedImageProvider {
  ref: ImageModelRef;
  provider: ImageProvider;
}

/** A config value still holding an unresolved `${ENV_VAR}` placeholder is treated as unset. */
function usable(value: string | undefined): string {
  return value && !value.startsWith('${') ? value : '';
}

export function resolveImageCredentials(
  providerId: ImageProviderId,
  config: GatewayConfig,
  secrets?: SecretsReader,
): ImageProviderCredentials | null {
  const namespace = `providers.${providerId}`;
  const providerConfig = config.providers?.[providerId];
  const apiKey = usable(secrets?.get(namespace, 'apiKey')) || usable(providerConfig?.apiKey);
  if (!apiKey) return null;
  const baseUrl = usable(secrets?.get(namespace, 'baseUrl')) || usable(providerConfig?.baseUrl);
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
