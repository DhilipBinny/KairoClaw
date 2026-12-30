import { OPENAI_IMAGE_MODEL_PREFIX } from './constants.js';

/** True for OpenAI image model ids, which must not be offered as chat models. */
export function isOpenAIImageModelId(id: string): boolean {
  return id.startsWith(OPENAI_IMAGE_MODEL_PREFIX);
}
