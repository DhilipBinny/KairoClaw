/**
 * Gemini models.list parsing. The list mixes chat models with speech, image,
 * music, transcription and agent models that also answer generateContent, so
 * only `gemini-*` ids without a non-chat marker are offered for chat.
 */
import type { ModelCapabilities } from '@agw/types';
import { GEMINI_PROVIDER_ID } from './gemini.js';

const CHAT_MODEL_PREFIX = 'gemini-';
const RESOURCE_PREFIX = 'models/';
const GENERATE_CONTENT_METHOD = 'generateContent';
/** Id words that mark a model as something other than a chat model. */
const NON_CHAT_WORDS: readonly string[] = [
  'tts', 'image', 'banana', 'embedding', 'transcribe', 'robotics', 'computer', 'omni', 'compaction', 'live', 'audio', 'aqa',
];
const DEFAULT_CONTEXT_WINDOW = 1_048_576;
const DEFAULT_MAX_OUTPUT = 65_536;
const GEMINI_TIMEOUT_MS = 180_000;

export interface GeminiModelInfo {
  name?: string;
  displayName?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  supportedGenerationMethods?: string[];
  thinking?: boolean;
}

/** True for a Gemini id usable as a chat model. */
export function isGeminiChatModelId(id: string): boolean {
  if (!id.startsWith(CHAT_MODEL_PREFIX)) return false;
  const words = id.toLowerCase().split(/[^a-z0-9.]+/);
  return !words.some((w) => NON_CHAT_WORDS.includes(w));
}

/** Chat models from a models.list response, keyed by bare model id. */
export function parseGeminiModels(models: GeminiModelInfo[]): Record<string, Partial<ModelCapabilities>> {
  const result: Record<string, Partial<ModelCapabilities>> = {};
  for (const m of models) {
    const id = (m.name ?? '').replace(RESOURCE_PREFIX, '');
    if (!id || !isGeminiChatModelId(id) || !m.supportedGenerationMethods?.includes(GENERATE_CONTENT_METHOD)) continue;
    result[id] = {
      contextWindow: m.inputTokenLimit || DEFAULT_CONTEXT_WINDOW,
      maxOutputTokens: m.outputTokenLimit || DEFAULT_MAX_OUTPUT,
      supportsVision: true,
      supportsThinking: m.thinking === true,
      supportsToolCalling: true,
      supportsStreaming: true,
      supportsStructuredOutput: true,
      timeoutMs: GEMINI_TIMEOUT_MS,
      provider: GEMINI_PROVIDER_ID,
      displayName: m.displayName || id,
      source: 'auto' as const,
    };
  }
  return result;
}
