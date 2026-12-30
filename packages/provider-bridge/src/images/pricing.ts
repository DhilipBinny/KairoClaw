import {
  OPENAI_IMAGE_OUTPUT_TOKENS, IMAGE_UNKNOWN_MODEL_OUTPUT_TOKENS, IMAGE_OUTPUT_USD_PER_TOKEN, IMAGE_INPUT_USD_PER_TOKEN,
  IMAGE_INPUT_TOKENS_PER_IMAGE, IMAGE_PROMPT_TOKENS_PER_CHAR, IMAGE_ESTIMATE_SAFETY_FACTOR,
} from './constants.js';
import type { ImageQuality, ImageUsage } from './types.js';

export interface ImageCostInput {
  /** Provider model id without the provider prefix. */
  model: string;
  quality: ImageQuality;
  inputImageCount: number;
  promptChars: number;
}

function inFamily(model: string, family: string): boolean {
  return model === family || (model.startsWith(`${family}-`));
}

function outputTokens(model: string, quality: ImageQuality): number {
  const family = OPENAI_IMAGE_OUTPUT_TOKENS.find(f => inFamily(model, f.family));
  return family ? family.tokens[quality] : IMAGE_UNKNOWN_MODEL_OUTPUT_TOKENS;
}

/**
 * Worst-case cost of one image for this model and quality, reserved against the
 * spending cap before the provider is called.
 */
export function estimateImageCostUsd(input: ImageCostInput): number {
  const inputTokens = Math.max(0, input.inputImageCount) * IMAGE_INPUT_TOKENS_PER_IMAGE
    + Math.max(0, input.promptChars) * IMAGE_PROMPT_TOKENS_PER_CHAR;
  const usd = outputTokens(input.model, input.quality) * IMAGE_OUTPUT_USD_PER_TOKEN + inputTokens * IMAGE_INPUT_USD_PER_TOKEN;
  return usd * IMAGE_ESTIMATE_SAFETY_FACTOR;
}

function validTokenCount(n: number): boolean {
  return Number.isInteger(n) && n >= 0;
}

/**
 * Cost to record after a call, priced from the provider's reported token usage.
 * Every request has a prompt and produces an image, so usage without both
 * input and output tokens, or with negative or fractional counts, is treated
 * as unreliable and the up-front estimate is recorded instead.
 */
export function recordedImageCostUsd(estimateUsd: number, usage: ImageUsage): number {
  const { inputTokens, outputTokens } = usage;
  if (!validTokenCount(inputTokens) || !validTokenCount(outputTokens) || inputTokens === 0 || outputTokens === 0) return estimateUsd;
  return outputTokens * IMAGE_OUTPUT_USD_PER_TOKEN + inputTokens * IMAGE_INPUT_USD_PER_TOKEN;
}
