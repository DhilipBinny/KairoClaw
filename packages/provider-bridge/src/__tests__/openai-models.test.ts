import { describe, it, expect } from 'vitest';
import { isOpenAIChatModelId } from '../openai-models.js';

describe('isOpenAIChatModelId', () => {
  it('accepts chat model families', () => {
    const ids = ['gpt-6-astra', 'gpt-5.4-mini-2026-03-17', 'gpt-4o', 'o3-mini', 'o4-mini', 'gpt-5-search-api'];

    expect(ids.filter(isOpenAIChatModelId)).toEqual(ids);
  });

  it('rejects realtime, audio, speech and transcription models', () => {
    const ids = ['gpt-realtime-2.1-mini', 'gpt-audio-1.5', 'gpt-4o-mini-tts', 'gpt-4o-transcribe-diarize', 'gpt-realtime-whisper', 'gpt-live-transcribe'];

    expect(ids.filter(isOpenAIChatModelId)).toEqual([]);
  });

  it('rejects image models and ids outside the chat families', () => {
    expect(['gpt-image-2', 'text-embedding-3-large', 'dall-e-3', 'whisper-1', 'meta/llama-3.1-70b-instruct'].filter(isOpenAIChatModelId)).toEqual([]);
  });
});
