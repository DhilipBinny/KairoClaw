import {
  IMAGE_PRICE_PER_IMAGE_USD, IMAGE_SIZE_COST_FACTOR, IMAGE_PRICE_PER_INPUT_IMAGE_USD,
  IMAGE_OUTPUT_USD_PER_TOKEN, IMAGE_INPUT_USD_PER_TOKEN,
} from './constants.js';
import type { ImageQuality, ImageSize, ImageUsage } from './types.js';

/** Upper-bound estimate of one image's cost, used to check the spending cap before calling the provider. */
export function estimateImageCostUsd(quality: ImageQuality, size: ImageSize, inputImageCount: number): number {
  const output = IMAGE_PRICE_PER_IMAGE_USD[quality] * IMAGE_SIZE_COST_FACTOR[size];
  return output + Math.max(0, inputImageCount) * IMAGE_PRICE_PER_INPUT_IMAGE_USD;
}

/**
 * Cost to record after a call: the provider's token usage priced conservatively,
 * never below the up-front estimate (usage can be missing or partial).
 */
export function recordedImageCostUsd(estimateUsd: number, usage: ImageUsage): number {
  const fromUsage = usage.outputTokens * IMAGE_OUTPUT_USD_PER_TOKEN + usage.inputTokens * IMAGE_INPUT_USD_PER_TOKEN;
  return Math.max(estimateUsd, fromUsage);
}
