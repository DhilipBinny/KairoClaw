import type { ImageQuality, ImageSize } from './types.js';

export const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1';

/** GPT image model ids start with this; used to tell image models from chat models in /v1/models. */
export const OPENAI_IMAGE_MODEL_PREFIX = 'gpt-image-';

/** OpenAI caps the edits `images` array at 16; the tool caps lower. */
export const OPENAI_MAX_INPUT_IMAGES = 16;

/** Longest prompt the Images API accepts. */
export const IMAGE_MAX_PROMPT_CHARS = 32_000;

/**
 * Largest input image accepted, before base64. OpenAI caps a data URL at
 * 20,971,520 characters; base64 grows data by 4/3, so 15 MiB stays under it.
 */
export const IMAGE_MAX_INPUT_BYTES = 15 * 1024 * 1024;

/** Largest image response read from the provider (one image, base64 inside JSON). */
export const IMAGE_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

export const IMAGE_CONNECT_TIMEOUT_MS = 15_000;
/** High-quality generations can take a few minutes. */
export const IMAGE_REQUEST_TIMEOUT_MS = 300_000;
export const IMAGE_LIST_MODELS_TIMEOUT_MS = 10_000;

/**
 * Estimated USD per image at 1024x1024, by quality. Slightly above OpenAI's
 * published GPT image output prices so the monthly cap errs on the safe side.
 */
export const IMAGE_PRICE_PER_IMAGE_USD: Record<ImageQuality, number> = {
  low: 0.025,
  medium: 0.045,
  high: 0.055,
};

/** Cost multiplier for the non-square sizes (more pixels than 1024x1024). `auto` assumes the larger size. */
export const IMAGE_SIZE_COST_FACTOR: Record<ImageSize, number> = {
  auto: 1.5,
  '1024x1024': 1,
  '1536x1024': 1.5,
  '1024x1536': 1.5,
};

/** Estimated USD per input image (reference, edit source or mask). */
export const IMAGE_PRICE_PER_INPUT_IMAGE_USD = 0.01;

/** OpenAI bills image output tokens at $30 per million. */
export const IMAGE_OUTPUT_USD_PER_TOKEN = 30 / 1_000_000;
/** Conservative estimate for image and text input tokens. */
export const IMAGE_INPUT_USD_PER_TOKEN = 10 / 1_000_000;
