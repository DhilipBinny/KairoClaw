import type { ImageQuality } from './types.js';

export const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1';

/** GPT image model ids start with this; used to tell image models from chat models in /v1/models. */
export const OPENAI_IMAGE_MODEL_PREFIX = 'gpt-image-';

/** OpenAI caps the edits `images` array at 16; the tool caps lower. */
export const OPENAI_MAX_INPUT_IMAGES = 16;

/** Longest prompt the Images API accepts. */
export const IMAGE_MAX_PROMPT_CHARS = 32_000;

/**
 * Largest input image accepted, in bytes. OpenAI caps an image data URL at
 * 20,971,520 characters; base64 grows data by 4/3, so 15,000,000 bytes plus the
 * `data:...;base64,` prefix stays under it.
 */
export const IMAGE_MAX_INPUT_BYTES = 15_000_000;

/** Largest image response read from the provider (one image, base64 inside JSON). */
export const IMAGE_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/** High-quality generations can take a few minutes. */
export const IMAGE_REQUEST_TIMEOUT_MS = 300_000;
export const IMAGE_LIST_MODELS_TIMEOUT_MS = 10_000;

/**
 * Output tokens per image by model family and quality, from OpenAI's published
 * cost table (developers.openai.com/api/docs/guides/image-generation). The
 * square 1024x1024 figure is used for every size because it is the largest of
 * the standard sizes. Longest prefix first: `gpt-image-2` also prefixes 2.5/2.6.
 */
export const OPENAI_IMAGE_OUTPUT_TOKENS: ReadonlyArray<{ prefix: string; tokens: Record<ImageQuality, number> }> = [
  { prefix: 'gpt-image-2.6', tokens: { low: 824, medium: 1_449, high: 1_756 } },
  { prefix: 'gpt-image-2.5', tokens: { low: 196, medium: 439, high: 1_756 } },
  { prefix: 'gpt-image-2', tokens: { low: 196, medium: 1_756, high: 7_024 } },
];

/** Unknown model (custom endpoint or a newer family): assume the most expensive published image. */
export const IMAGE_UNKNOWN_MODEL_OUTPUT_TOKENS = 7_024;

/** OpenAI bills image output tokens at $30 per million. */
export const IMAGE_OUTPUT_USD_PER_TOKEN = 30 / 1_000_000;
/** Image and text input tokens, priced at or above OpenAI's published input rates. */
export const IMAGE_INPUT_USD_PER_TOKEN = 10 / 1_000_000;
/** Assumed input tokens per reference image, edit source or mask (observed about 1,000 at 1024x1024). */
export const IMAGE_INPUT_TOKENS_PER_IMAGE = 3_000;
/** Rough characters per prompt token, for the up-front estimate. */
export const IMAGE_PROMPT_CHARS_PER_TOKEN = 4;
/** Headroom on the up-front estimate so the reservation stays above the real charge. */
export const IMAGE_ESTIMATE_SAFETY_FACTOR = 1.1;

/** Hosts allowed to use plain HTTP for a custom image endpoint; anything else must use HTTPS. */
export const IMAGE_LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
