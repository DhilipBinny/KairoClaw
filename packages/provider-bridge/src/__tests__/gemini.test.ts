import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ChatArgs } from '@agw/types';
import { GeminiProvider, GEMINI_API_KEY_HEADER } from '../gemini.js';
import { classifyError } from '../errors.js';
import { isGeminiChatModelId, parseGeminiModels } from '../gemini-models.js';
import { lookupModelPricing } from '../pricing.js';

const ARGS: ChatArgs = { model: 'gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }], systemPrompt: '' };

/** A streaming response whose bytes arrive split at arbitrary points. */
function sseResponse(chunks: unknown[], splitEvery = 7): Response {
  const text = chunks.map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`).join('');
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += splitEvery) controller.enqueue(bytes.slice(i, i + splitEvery));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function mockFetch(response: Response) {
  const spy = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => response);
  vi.stubGlobal('fetch', spy);
  return spy;
}

const provider = () => new GeminiProvider({ apiKey: 'test-key', defaultModel: 'gemini-3.8-flash' });

afterEach(() => { vi.unstubAllGlobals(); });

describe('GeminiProvider.chat', () => {
  it('streams text and reports usage with thinking counted as output', async () => {
    mockFetch(sseResponse([
      { candidates: [{ content: { parts: [{ text: 'Hel' }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1 } },
      { candidates: [{ content: { parts: [{ text: 'lo' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, thoughtsTokenCount: 5, cachedContentTokenCount: 4 } },
    ]));
    const deltas: string[] = [];

    const result = await provider().chat({ ...ARGS, onDelta: (d) => deltas.push(d) });

    expect([result.text, deltas, result.usage]).toEqual(['Hello', ['Hel', 'lo'], { inputTokens: 10, outputTokens: 7, cacheReadTokens: 4 }]);
  });

  it('returns tool calls with their signature and generates missing ids', async () => {
    mockFetch(sseResponse([
      { candidates: [{ content: { parts: [{ functionCall: { name: 'f', args: { a: 1 }, id: 'call_1' }, thoughtSignature: 'SIG' }] } }] },
      { candidates: [{ content: { parts: [{ functionCall: { name: 'g', args: {} } }] } }] },
    ]));

    const result = await provider().chat(ARGS);

    expect(result.toolCalls?.[0]).toEqual({ id: 'call_1', function: { name: 'f', arguments: '{"a":1}' }, thoughtSignature: 'SIG' });
    expect(result.toolCalls?.[1].id).toMatch(/^gemini-call-/);
  });

  it('separates thought summaries from the answer', async () => {
    mockFetch(sseResponse([{ candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text: 'answer' }] } }] }]));
    const thoughts: string[] = [];

    const result = await provider().chat({ ...ARGS, onThinkingDelta: (d) => thoughts.push(d) });

    expect([result.text, result.thinkingText, thoughts]).toEqual(['answer', 'thinking…', ['thinking…']]);
  });

  it('sends the key in a header, refuses redirects and builds the request body', async () => {
    const spy = mockFetch(sseResponse([{ candidates: [{ content: { parts: [{ text: '{}' }] } }] }]));

    await provider().chat({
      ...ARGS,
      systemPrompt: { cached: 'Be brief.', dynamic: 'Today.' },
      tools: [{ name: 't', description: 'd', parameters: { type: 'object', properties: {} } }],
      thinkingConfig: { enabled: true, mode: 'enabled', budgetTokens: 512 },
      responseFormat: { type: 'json_schema', name: 'x', schema: { type: 'object' } },
    });

    const [url, init] = spy.mock.calls[0];
    const body = JSON.parse(String(init?.body));
    expect(String(url)).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse');
    expect([(init?.headers as Record<string, string>)[GEMINI_API_KEY_HEADER], init?.redirect]).toEqual(['test-key', 'error']);
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'Be brief.\n\nToday.' }] });
    expect(body.generationConfig).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingBudget: 512 },
      responseMimeType: 'application/json',
      responseJsonSchema: { type: 'object' },
    });
    expect(body.tools[0].functionDeclarations[0].parametersJsonSchema).toEqual({ type: 'object', properties: {} });
  });

  it('parses structured output', async () => {
    mockFetch(sseResponse([{ candidates: [{ content: { parts: [{ text: '{"city":"Oslo"}' }] } }] }]));

    const result = await provider().chat({ ...ARGS, responseFormat: { type: 'json_object' } });

    expect(result.parsedOutput).toEqual({ city: 'Oslo' });
  });

  it('reports an invalid key as an authentication error', async () => {
    mockFetch(new Response(JSON.stringify({
      error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] },
    }), { status: 400 }));

    const error = await provider().chat(ARGS).catch((e: unknown) => e);

    expect(classifyError(error).type).toBe('auth_error');
  });

  it('keeps the HTTP status of other errors so rate limits are retried', async () => {
    mockFetch(new Response(JSON.stringify({ error: { code: 429, message: 'Resource exhausted', status: 'RESOURCE_EXHAUSTED' } }), { status: 429 }));

    const error = await provider().chat(ARGS).catch((e: unknown) => e);

    expect(classifyError(error).type).toBe('rate_limit');
  });

  it('fails when the prompt is blocked and nothing was produced', async () => {
    mockFetch(sseResponse([{ promptFeedback: { blockReason: 'SAFETY' } }]));

    await expect(provider().chat(ARGS)).rejects.toThrow('Gemini blocked the prompt (SAFETY)');
  });
});

describe('Gemini model list', () => {
  it('offers only chat models', () => {
    const ids = ['gemini-3.8-flash', 'gemini-3.8-flash-tts', 'gemini-nano-banana-3', 'gemini-3.1-flash-image', 'gemini-2.5-computer-use-preview-10-2025', 'gemini-omni-1.2-flash', 'lyria-4', 'gemma-4-31b-it'];

    expect(ids.filter(isGeminiChatModelId)).toEqual(['gemini-3.8-flash']);
  });

  it('reads limits and thinking support from models.list', () => {
    const parsed = parseGeminiModels([
      { name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: ['generateContent'], thinking: true },
      { name: 'models/gemini-embedding-2', supportedGenerationMethods: ['embedContent'] },
    ]);

    expect(Object.keys(parsed)).toEqual(['gemini-3.8-flash']);
    expect(parsed['gemini-3.8-flash']).toMatchObject({ contextWindow: 1048576, maxOutputTokens: 65536, supportsThinking: true, provider: 'gemini' });
  });
});

describe('Gemini prices', () => {
  it('prices a listed model with its cache-read rate', () => {
    expect(lookupModelPricing('gemini-3.5-flash-lite')).toEqual({ input: 0.3, output: 2.5, cacheRead: 0.03 });
  });

  it('leaves a model with prompt-size price tiers unpriced', () => {
    expect(lookupModelPricing('gemini-3.1-pro-preview')).toBeNull();
  });
});

describe('Gemini streaming edge cases', () => {
  function rawResponse(text: string, splitEvery = 3): Response {
    const bytes = new TextEncoder().encode(text);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += splitEvery) controller.enqueue(bytes.slice(i, i + splitEvery));
        controller.close();
      },
    });
    return new Response(body, { status: 200 });
  }

  it('reads events written without a space after "data:" and across CRLF splits', async () => {
    mockFetch(rawResponse('data:{"candidates":[{"content":{"parts":[{"text":"a"}]}}]}\r\n\r\ndata: {"candidates":[{"content":{"parts":[{"text":"b"}]}}]}\r\n\r\n'));

    expect((await provider().chat(ARGS)).text).toBe('ab');
  });

  it('joins an event split over several data lines', async () => {
    mockFetch(rawResponse('data: {"candidates":[{"content":\ndata: {"parts":[{"text":"joined"}]}}]}\n\n'));

    expect((await provider().chat(ARGS)).text).toBe('joined');
  });

  it('fails on an error event in the stream', async () => {
    mockFetch(sseResponse([{ error: { code: 503, message: 'The model is overloaded', status: 'UNAVAILABLE' } }]));

    const error = await provider().chat(ARGS).catch((e: unknown) => e) as { status?: number; message: string };

    expect([error.status, error.message]).toEqual([503, 'Gemini API error (503): The model is overloaded']);
  });

  it('fails when the model stops for safety without answering, so failover can run', async () => {
    mockFetch(sseResponse([{ candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] }]));

    await expect(provider().chat(ARGS)).rejects.toThrow('Gemini returned no answer (SAFETY)');
  });

  it('never sends a key with characters a key cannot have', async () => {
    const spy = mockFetch(sseResponse([]));
    const bad = new GeminiProvider({ apiKey: 'abc\ndef', defaultModel: 'gemini-3.8-flash' });

    const error = await bad.chat(ARGS).catch((e: unknown) => e) as Error;

    expect(spy).not.toHaveBeenCalled();
    expect(error.message).not.toContain('abc');
  });
});
