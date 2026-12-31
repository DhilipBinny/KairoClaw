import type { ImageQuality, ImageSize } from './types.js';

/** Sizes the image_generate tool offers; adapters map them to what their API takes. */
export const IMAGE_SIZES: readonly ImageSize[] = ['auto', '1024x1024', '1536x1024', '1024x1536'];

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
/** Largest provider error body read (only its error code is used). */
export const IMAGE_MAX_ERROR_BODY_BYTES = 64 * 1024;

/** High-quality generations can take a few minutes. */
export const IMAGE_REQUEST_TIMEOUT_MS = 300_000;
export const IMAGE_LIST_MODELS_TIMEOUT_MS = 10_000;

/**
 * Output tokens per image by model family and quality, from OpenAI's published
 * cost table (developers.openai.com/api/docs/guides/image-generation). The
 * square 1024x1024 figure is used for every size because it is the largest of
 * the standard sizes. A model belongs to a family when its id is the family
 * name, optionally followed by `-<variant or date>` (gpt-image-2.6-flare,
 * gpt-image-2-2026-04-21); anything else counts as unknown.
 */
export const OPENAI_IMAGE_OUTPUT_TOKENS: ReadonlyArray<{ family: string; tokens: Record<ImageQuality, number> }> = [
  { family: 'gpt-image-2.6', tokens: { low: 824, medium: 1_449, high: 1_756 } },
  { family: 'gpt-image-2.5', tokens: { low: 196, medium: 439, high: 1_756 } },
  { family: 'gpt-image-2', tokens: { low: 196, medium: 1_756, high: 7_024 } },
];

/** Unknown model (custom endpoint or a newer family): assume the most expensive published image. */
export const IMAGE_UNKNOWN_MODEL_OUTPUT_TOKENS = 7_024;

/** OpenAI bills image output tokens at $30 per million. */
export const IMAGE_OUTPUT_USD_PER_TOKEN = 30 / 1_000_000;
/** Image and text input tokens, priced at or above OpenAI's published input rates. */
export const IMAGE_INPUT_USD_PER_TOKEN = 10 / 1_000_000;
/** Assumed input tokens per reference image, edit source or mask (observed about 1,000 at 1024x1024). */
export const IMAGE_INPUT_TOKENS_PER_IMAGE = 3_000;
/** Prompt tokens are assumed to be at most one per character, an upper bound for ordinary text. */
export const IMAGE_PROMPT_TOKENS_PER_CHAR = 1;
/** Headroom on the up-front estimate so the reservation stays above the real charge. */
export const IMAGE_ESTIMATE_SAFETY_FACTOR = 1.1;

/** Hosts allowed to use plain HTTP for a custom image endpoint; anything else must use HTTPS. */
export const IMAGE_LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Resolutions Gemini image models accept in generationConfig.imageConfig.imageSize. */
export type GeminiImageSize = '1K' | '2K' | '4K';

export interface GeminiImageModelSpec {
  /** Model id, or the start of one followed by `-<variant>` (gemini-3-pro-image-preview). */
  family: string;
  /** Resolutions the model accepts, smallest first; empty when it has one size and imageSize is not sent. */
  sizes: readonly GeminiImageSize[];
  /** Output image tokens per resolution. */
  tokensBySize: Readonly<Partial<Record<GeminiImageSize, number>>>;
  /** Output image tokens when the model has no size choice. */
  defaultTokens: number;
  supportsTransparentBackground: boolean;
  maxInputImages: number;
  /** USD per million tokens: input (text and image), image output, and text or thinking output. */
  rates: { input: number; imageOutput: number; textOutput: number };
}

const GEMINI_MAX_REFERENCE_IMAGES = 14;

/**
 * Gemini native image models, from Google's image generation guide and price
 * list (ai.google.dev/gemini-api/docs/image-generation, .../pricing). Output
 * token counts are Google's per-image figures; transparent backgrounds were
 * checked against the API (refused by the Flash Lite model).
 */
export const GEMINI_IMAGE_MODELS: readonly GeminiImageModelSpec[] = [
  {
    family: 'gemini-nano-banana-3', sizes: ['1K', '2K', '4K'], tokensBySize: { '1K': 1_120, '2K': 1_680, '4K': 3_780 }, defaultTokens: 1_120,
    supportsTransparentBackground: true, maxInputImages: GEMINI_MAX_REFERENCE_IMAGES, rates: { input: 1.5, imageOutput: 30, textOutput: 7.5 },
  },
  {
    family: 'gemini-nano-banana-2.1', sizes: ['1K', '2K', '4K'], tokensBySize: { '1K': 1_120, '2K': 1_680, '4K': 3_780 }, defaultTokens: 1_120,
    supportsTransparentBackground: false, maxInputImages: GEMINI_MAX_REFERENCE_IMAGES, rates: { input: 1.5, imageOutput: 30, textOutput: 7.5 },
  },
  {
    family: 'gemini-3.1-flash-image', sizes: ['1K', '2K', '4K'], tokensBySize: { '1K': 1_120, '2K': 1_680, '4K': 2_520 }, defaultTokens: 1_120,
    supportsTransparentBackground: false, maxInputImages: GEMINI_MAX_REFERENCE_IMAGES, rates: { input: 0.5, imageOutput: 60, textOutput: 3 },
  },
  {
    family: 'gemini-3.1-flash-lite-image', sizes: ['1K'], tokensBySize: { '1K': 1_120 }, defaultTokens: 1_120,
    supportsTransparentBackground: false, maxInputImages: GEMINI_MAX_REFERENCE_IMAGES, rates: { input: 0.25, imageOutput: 30, textOutput: 1.5 },
  },
  {
    family: 'gemini-3-pro-image', sizes: ['1K', '2K', '4K'], tokensBySize: { '1K': 1_120, '2K': 1_120, '4K': 2_000 }, defaultTokens: 1_120,
    supportsTransparentBackground: false, maxInputImages: GEMINI_MAX_REFERENCE_IMAGES, rates: { input: 2, imageOutput: 120, textOutput: 12 },
  },
  {
    family: 'nano-banana-pro', sizes: ['1K', '2K', '4K'], tokensBySize: { '1K': 1_120, '2K': 1_120, '4K': 2_000 }, defaultTokens: 1_120,
    supportsTransparentBackground: false, maxInputImages: GEMINI_MAX_REFERENCE_IMAGES, rates: { input: 2, imageOutput: 120, textOutput: 12 },
  },
  {
    family: 'gemini-2.5-flash-image', sizes: [], tokensBySize: {}, defaultTokens: 1_290,
    supportsTransparentBackground: false, maxInputImages: 3, rates: { input: 0.3, imageOutput: 30, textOutput: 2.5 },
  },
];

/** A Gemini image model not in the table: the largest published token count at the highest published rates. */
export const GEMINI_UNKNOWN_IMAGE_MODEL: GeminiImageModelSpec = {
  family: '', sizes: ['1K', '2K', '4K'], tokensBySize: { '1K': 3_780, '2K': 3_780, '4K': 3_780 }, defaultTokens: 3_780,
  supportsTransparentBackground: false, maxInputImages: GEMINI_MAX_REFERENCE_IMAGES, rates: { input: 2, imageOutput: 120, textOutput: 12 },
};

/**
 * Resolution asked for at each quality; lowered to the largest the model
 * supports. 4K is never requested: those files run past 10 MB, which chat
 * apps refuse to show as photos, and 2K already exceeds the largest OpenAI size.
 */
export const GEMINI_QUALITY_IMAGE_SIZE: Readonly<Record<ImageQuality, GeminiImageSize>> = { low: '1K', medium: '1K', high: '2K' };

/** Aspect ratio for each tool size; `auto` sends none, so the model follows the reference images. */
export const GEMINI_SIZE_ASPECT_RATIO: Readonly<Partial<Record<ImageSize, string>>> = {
  '1024x1024': '1:1', '1536x1024': '3:2', '1024x1536': '2:3',
};

/**
 * Allowance for text and thinking tokens an image call adds on top of the
 * image (observed 200-400). Reserved at the image rate, which is what any
 * output without a modality split is recorded at.
 */
export const GEMINI_IMAGE_EXTRA_OUTPUT_TOKENS = 1_000;

/**
 * Gemini caps a request with inline images at 20 MB. Base64 grows data by
 * 4/3, so 14 MB of images is 18.7 MB encoded, leaving room for the prompt and
 * JSON framing.
 */
export const GEMINI_MAX_INLINE_IMAGE_BYTES = 14_000_000;

/** Largest Gemini error body read (only its status and reason are used). */
export const GEMINI_MAX_ERROR_BODY_BYTES = 64 * 1024;
