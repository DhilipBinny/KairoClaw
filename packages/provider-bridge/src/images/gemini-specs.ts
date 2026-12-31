/**
 * Per-model facts for Gemini image models: which ids are image models, what
 * each accepts, and what an image costs.
 */
import {
  GEMINI_IMAGE_MODELS, GEMINI_UNKNOWN_IMAGE_MODEL, GEMINI_QUALITY_IMAGE_SIZE, GEMINI_IMAGE_EXTRA_OUTPUT_TOKENS,
  IMAGE_INPUT_TOKENS_PER_IMAGE, IMAGE_SIZES, IMAGE_PROMPT_TOKENS_PER_CHAR, IMAGE_ESTIMATE_SAFETY_FACTOR,
  type GeminiImageModelSpec, type GeminiImageSize,
} from './constants.js';
import { inFamily, unreliableUsage } from './pricing.js';
import type { ImageCapabilities, ImageCostInput, ImageQuality, ImageUsage } from './types.js';

const IMAGE_ID_PREFIXES = ['gemini-', 'nano-banana'];
/** Id words that mark a Gemini model as an image model (Imagen uses a different API and is not included). */
const IMAGE_WORDS = new Set(['image', 'banana']);
const PER_MILLION = 1_000_000;

/** True for a Gemini model id that generates images through generateContent. */
export function isGeminiImageModelId(id: string): boolean {
  if (!IMAGE_ID_PREFIXES.some(prefix => id.startsWith(prefix))) return false;
  return id.toLowerCase().split(/[^a-z0-9.]+/).some(word => IMAGE_WORDS.has(word));
}

/** The table entry for a model, or the worst-case entry when it is not listed. */
export function geminiImageSpec(model: string): GeminiImageModelSpec {
  return GEMINI_IMAGE_MODELS.find(spec => inFamily(model, spec.family)) ?? GEMINI_UNKNOWN_IMAGE_MODEL;
}

/**
 * Resolution to request for a quality: the quality's size, lowered to the
 * largest the model supports. Undefined when the model has no size choice.
 */
export function geminiImageSize(spec: GeminiImageModelSpec, quality: ImageQuality): GeminiImageSize | undefined {
  if (spec.sizes.length === 0) return undefined;
  const wanted = GEMINI_QUALITY_IMAGE_SIZE[quality];
  const order: readonly GeminiImageSize[] = ['1K', '2K', '4K'];
  const fitting = spec.sizes.filter(size => order.indexOf(size) <= order.indexOf(wanted));
  return fitting.length > 0 ? fitting[fitting.length - 1] : spec.sizes[0];
}

export function geminiImageCapabilities(model: string): ImageCapabilities {
  const spec = geminiImageSpec(model);
  return {
    maxInputImages: spec.maxInputImages,
    // Masks are only offered through Google's newer Interactions API.
    supportsMask: false,
    supportsTransparentBackground: spec.supportsTransparentBackground,
    // The model picks PNG or JPEG itself; generateContent has no format option.
    formats: [],
    sizes: IMAGE_SIZES,
  };
}

function imageTokens(spec: GeminiImageModelSpec, quality: ImageQuality): number {
  const size = geminiImageSize(spec, quality);
  return (size && spec.tokensBySize[size]) || spec.defaultTokens;
}

/** Worst-case cost of one Gemini image, reserved against the spending cap before the call. */
export function estimateGeminiImageCostUsd(input: ImageCostInput): number {
  const spec = geminiImageSpec(input.model);
  const inputTokens = Math.max(0, input.inputImageCount) * IMAGE_INPUT_TOKENS_PER_IMAGE
    + Math.max(0, input.promptChars) * IMAGE_PROMPT_TOKENS_PER_CHAR;
  const outputTokens = imageTokens(spec, input.quality) + GEMINI_IMAGE_EXTRA_OUTPUT_TOKENS;
  const usd = (outputTokens * spec.rates.imageOutput + inputTokens * spec.rates.input) / PER_MILLION;
  return usd * IMAGE_ESTIMATE_SAFETY_FACTOR;
}

/**
 * Cost of a finished call from Gemini's usage report: image tokens at the
 * image rate, other output (text, thinking) at the text rate. Without the
 * split, all output is priced as image tokens, the higher rate.
 */
export function recordedGeminiImageCostUsd(model: string, estimateUsd: number, usage: ImageUsage): number {
  if (unreliableUsage(usage)) return estimateUsd;
  const { rates } = geminiImageSpec(model);
  const imageOut = usage.imageOutputTokens ?? usage.outputTokens;
  const textOut = usage.outputTokens - imageOut;
  return (imageOut * rates.imageOutput + textOut * rates.textOutput + usage.inputTokens * rates.input) / PER_MILLION;
}
