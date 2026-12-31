/**
 * Which ids from OpenAI's model list can be offered as chat models.
 */
import { isOpenAIImageModelId } from './images/models.js';

/** Id prefixes of OpenAI's chat model families. */
const OPENAI_CHAT_ID_PREFIXES = ['gpt-', 'o1', 'o3', 'o4'] as const;

/**
 * Id words of OpenAI models that use other APIs (realtime, audio, speech) and
 * fail on chat completions.
 */
const OPENAI_NON_CHAT_ID_WORDS: ReadonlySet<string> = new Set(['realtime', 'audio', 'transcribe', 'tts', 'whisper']);

/** True for an id OpenAI's model list returns that can be used for chat. */
export function isOpenAIChatModelId(id: string): boolean {
  if (isOpenAIImageModelId(id)) return false;
  if (!OPENAI_CHAT_ID_PREFIXES.some(prefix => id.startsWith(prefix))) return false;
  return !id.toLowerCase().split(/[^a-z0-9]+/).some(word => OPENAI_NON_CHAT_ID_WORDS.has(word));
}
