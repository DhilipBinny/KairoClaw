import { GeminiImageProvider } from './gemini.js';
import { OpenAIImageProvider } from './openai.js';
import type { ImageProvider, ImageProviderCredentials } from './types.js';

/** Providers that have an image adapter. A model ref's prefix must be one of these. */
export const IMAGE_PROVIDER_IDS = ['openai', 'gemini'] as const;
export type ImageProviderId = typeof IMAGE_PROVIDER_IDS[number];

export function isImageProviderId(id: string): id is ImageProviderId {
  return (IMAGE_PROVIDER_IDS as readonly string[]).includes(id);
}

export interface ImageModelRef {
  providerId: ImageProviderId;
  model: string;
}

/** Split `openai/gpt-image-2.6-flare` into provider and model; null when malformed or the provider has no adapter. */
export function parseImageModelRef(ref: string | undefined): ImageModelRef | null {
  if (!ref) return null;
  const slash = ref.indexOf('/');
  if (slash <= 0 || slash === ref.length - 1) return null;
  const providerId = ref.slice(0, slash);
  const model = ref.slice(slash + 1);
  return isImageProviderId(providerId) ? { providerId, model } : null;
}

export function createImageProvider(providerId: ImageProviderId, credentials: ImageProviderCredentials): ImageProvider {
  switch (providerId) {
    case 'openai':
      return new OpenAIImageProvider(credentials);
    case 'gemini':
      return new GeminiImageProvider({ apiKey: credentials.apiKey });
  }
}

export { OpenAIImageProvider, isAllowedImageBaseUrl } from './openai.js';
export { GeminiImageProvider } from './gemini.js';
export { isGeminiImageModelId, geminiImageSpec, geminiImageSize, estimateGeminiImageCostUsd, recordedGeminiImageCostUsd } from './gemini-specs.js';
export { estimateImageCostUsd, recordedImageCostUsd, type ImageCostInput } from './pricing.js';
export { sniffImageMime, IMAGE_EXTENSION } from './mime.js';
export { isOpenAIImageModelId } from './models.js';
export { OPENAI_IMAGE_MODEL_PREFIX, IMAGE_MAX_INPUT_BYTES, IMAGE_MAX_PROMPT_CHARS, IMAGE_REQUEST_TIMEOUT_MS, IMAGE_SIZES } from './constants.js';
export * from './types.js';
