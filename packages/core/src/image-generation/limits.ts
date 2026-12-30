import type { GatewayConfig, ImageGenerationToolConfig } from '@agw/types';
import { IMAGE_GEN_DEFAULTS } from '../constants.js';

/** Effective image generation limits: saved settings over the defaults. */
export function imageGenerationLimits(config: GatewayConfig | undefined): ImageGenerationToolConfig {
  const saved = config?.tools?.imageGeneration;
  return {
    defaultQuality: saved?.defaultQuality ?? IMAGE_GEN_DEFAULTS.defaultQuality,
    maxQuality: saved?.maxQuality ?? IMAGE_GEN_DEFAULTS.maxQuality,
    monthlyCapUsd: saved?.monthlyCapUsd ?? IMAGE_GEN_DEFAULTS.monthlyCapUsd,
    perUserDailyLimit: saved?.perUserDailyLimit ?? IMAGE_GEN_DEFAULTS.perUserDailyLimit,
  };
}
