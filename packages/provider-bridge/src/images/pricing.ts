import {
  OPENAI_IMAGE_OUTPUT_TOKENS, IMAGE_UNKNOWN_MODEL_OUTPUT_TOKENS, IMAGE_OUTPUT_USD_PER_TOKEN, IMAGE_INPUT_USD_PER_TOKEN,
  IMAGE_INPUT_TOKENS_PER_IMAGE, IMAGE_PROMPT_CHARS_PER_TOKEN, IMAGE_ESTIMATE_SAFETY_FACTOR,
} from './constants.js';
import type { ImageQuality, ImageUsage } from './types.js';

export interface ImageCostInput {
  /** Provider model id without the provider prefix. */
  model: string;
  quality: ImageQuality;
  inputImageCount: number;
  promptChars: number;
}

function outputTokens(model: string, quality: ImageQuality): number {
  const family = OPENAI_IMAGE_OUTPUT_TOKENS.find(f => model.startsWith(f.prefix));
  return family ? family.tokens[quality] : IMAGE_UNKNOWN_MODEL_OUTPUT_TOKENS;
}

/**
 * Worst-case cost of one image for this model and quality, reserved against the
 * spending cap before the provider is called.
 */
export function estimateImageCostUsd(input: ImageCostInput): number {
  const inputTokens = Math.max(0, input.inputImageCount) * IMAGE_INPUT_TOKENS_PER_IMAGE
    + Math.ceil(Math.max(0, input.promptChars) / IMAGE_PROMPT_CHARS_PER_TOKEN);
  const usd = outputTokens(input.model, input.quality) * IMAGE_OUTPUT_USD_PER_TOKEN + inputTokens * IMAGE_INPUT_USD_PER_TOKEN;
  return usd * IMAGE_ESTIMATE_SAFETY_FACTOR;
}

/**
 * Cost to record after a call: priced from the provider's reported token usage,
 * or the up-front estimate when the provider reported no usage.
 */
export function recordedImageCostUsd(estimateUsd: number, usage: ImageUsage): number {
  if (usage.outputTokens <= 0) return estimateUsd;
  return usage.outputTokens * IMAGE_OUTPUT_USD_PER_TOKEN + usage.inputTokens * IMAGE_INPUT_USD_PER_TOKEN;
}
