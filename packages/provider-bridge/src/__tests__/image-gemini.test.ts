import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  GeminiImageProvider, createImageProvider, fetchGeminiModelList, parseImageModelRef, isGeminiImageModelId, isGeminiChatModelId,
  geminiImageSize, geminiImageSpec, estimateGeminiImageCostUsd, recordedGeminiImageCostUsd, type ImageRequest,
} from '../index.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const FAKE_KEY = 'AIza-test-secret-value-1234';
const LITE = 'gemini-3.1-flash-lite-image';
const NB3 = 'gemini-nano-banana-3';

function baseRequest(overrides: Partial<ImageRequest> = {}): ImageRequest {
  return { model: NB3, prompt: 'a red bicycle', size: '1024x1024', quality: 'medium', background: 'auto', ...overrides };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Shape observed from the live API: one inline image part, IMAGE modality tokens in candidatesTokensDetails. */
function okImage(image: Buffer = JPEG, extraParts: unknown[] = []): Response {
  return jsonResponse(200, {
    candidates: [{ content: { parts: [...extraParts, { inlineData: { mimeType: 'image/jpeg', data: image.toString('base64') }, thoughtSignature: 'sig' }] }, finishReason: 'STOP' }],
    usageMetadata: {
      promptTokenCount: 13, candidatesTokenCount: 1481, thoughtsTokenCount: 200,
      candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 1120 }],
    },
    modelVersion: NB3,
  });
}

function mockFetch(...responses: Array<Response | Error>) {
  const fn = vi.fn(async (_url: string, _init?: RequestInit) => {
    const next = responses.length > 1 ? responses.shift()! : responses[0]!;
    if (next instanceof Error) throw next;
    return next;
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function sentBody(fn: ReturnType<typeof mockFetch>): { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>; generationConfig: Record<string, unknown> } {
  return JSON.parse((fn.mock.calls[0]![1] as RequestInit).body as string);
}

const provider = () => new GeminiImageProvider({ apiKey: FAKE_KEY });

afterEach(() => { vi.unstubAllGlobals(); });

describe('GeminiImageProvider.generate request', () => {
  it('posts to generateContent on the official API with the key only in the header', async () => {
    const fetchFn = mockFetch(okImage());
    await provider().generate(baseRequest());
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${NB3}:generateContent`);
    expect((init!.headers as Record<string, string>)['x-goog-api-key']).toBe(FAKE_KEY);
    expect(`${url}${init!.body as string}`).not.toContain(FAKE_KEY);
  });

  it('asks for an image at the aspect ratio and resolution of the requested size and quality', async () => {
    const fetchFn = mockFetch(okImage());
    await provider().generate(baseRequest({ size: '1536x1024', quality: 'high' }));
    expect(sentBody(fetchFn).generationConfig).toEqual({ responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '3:2', imageSize: '2K' } });
  });

  it('sends input images inline before the prompt', async () => {
    const fetchFn = mockFetch(okImage());
    await provider().generate(baseRequest({ images: [{ data: PNG, mimeType: 'image/png' }] }));
    expect(sentBody(fetchFn).contents).toEqual([{ role: 'user', parts: [
      { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } },
      { text: 'a red bicycle' },
    ] }]);
  });

  it('lowers the resolution to the largest the model offers', async () => {
    const fetchFn = mockFetch(okImage());
    await provider().generate(baseRequest({ model: LITE, quality: 'high', size: 'auto' }));
    expect(sentBody(fetchFn).generationConfig).toEqual({ responseModalities: ['IMAGE'], imageConfig: { imageSize: '1K' } });
  });

  it('sends no image settings to a model without size choice when the size is auto', async () => {
    const fetchFn = mockFetch(okImage());
    await provider().generate(baseRequest({ model: 'gemini-2.5-flash-image', size: 'auto' }));
    expect(sentBody(fetchFn).generationConfig).toEqual({ responseModalities: ['IMAGE'] });
  });

  it('asks for a transparent background on a model that supports it', async () => {
    const fetchFn = mockFetch(okImage(PNG));
    await provider().generate(baseRequest({ background: 'transparent' }));
    expect(sentBody(fetchFn).generationConfig.imageConfig).toMatchObject({ background: 'TRANSPARENT' });
  });

  it('refuses a transparent background on a model without it, before calling Google', async () => {
    const fetchFn = mockFetch(okImage());
    await expect(provider().generate(baseRequest({ model: LITE, background: 'transparent' }))).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('refuses a mask, before calling Google', async () => {
    const fetchFn = mockFetch(okImage());
    const req = baseRequest({ images: [{ data: PNG, mimeType: 'image/png' }], mask: { data: PNG, mimeType: 'image/png' } });
    await expect(provider().generate(req)).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('refuses inline images over the request size limit', async () => {
    const fetchFn = mockFetch(okImage());
    const big = { data: Buffer.alloc(8_000_000), mimeType: 'image/png' as const };
    await expect(provider().generate(baseRequest({ images: [big, big] }))).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('refuses a key a header cannot carry without sending it', async () => {
    const fetchFn = mockFetch(okImage());
    await expect(new GeminiImageProvider({ apiKey: 'bad key\n' }).generate(baseRequest())).rejects.toMatchObject({ code: 'not_configured' });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('GeminiImageProvider.generate response', () => {
  it('returns the image with its sniffed type, the model and the token split', async () => {
    mockFetch(okImage());
    const result = await provider().generate(baseRequest());
    expect(result).toEqual({
      images: [{ data: JPEG, mimeType: 'image/jpeg' }],
      model: NB3,
      usage: { inputTokens: 13, outputTokens: 1681, imageOutputTokens: 1120 },
    });
  });

  it('skips thought images and text parts', async () => {
    mockFetch(okImage(JPEG, [{ text: 'Here it is' }, { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') }, thought: true }]));
    const result = await provider().generate(baseRequest());
    expect(result.images[0]!.mimeType).toBe('image/jpeg');
  });

  it('reports a blocked prompt as content_blocked, not billed', async () => {
    mockFetch(jsonResponse(200, { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }));
    await expect(provider().generate(baseRequest())).rejects.toMatchObject({ code: 'content_blocked', maybeBilled: false });
  });

  it('marks a blocked answer as possibly billed when Gemini reports thinking or output tokens', async () => {
    mockFetch(jsonResponse(200, {
      candidates: [{ content: { parts: [] }, finishReason: 'IMAGE_SAFETY' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 0, thoughtsTokenCount: 300 },
    }));
    await expect(provider().generate(baseRequest())).rejects.toMatchObject({ code: 'content_blocked', maybeBilled: true });
  });

  it('does not trust a token split without a positive IMAGE count', async () => {
    const body = (details: unknown[]) => ({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/jpeg', data: JPEG.toString('base64') } }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 13, candidatesTokenCount: 1481, candidatesTokensDetails: details },
    });
    mockFetch(jsonResponse(200, body([])), jsonResponse(200, body([{ modality: 'TEXT', tokenCount: 361 }])));
    const usages = [(await provider().generate(baseRequest())).usage, (await provider().generate(baseRequest())).usage];
    expect(usages).toEqual([{ inputTokens: 13, outputTokens: 1481 }, { inputTokens: 13, outputTokens: 1481 }]);
  });

  it('reports an image withheld by the safety filter as content_blocked', async () => {
    mockFetch(jsonResponse(200, { candidates: [{ content: { parts: [] }, finishReason: 'IMAGE_SAFETY' }] }));
    await expect(provider().generate(baseRequest())).rejects.toMatchObject({ code: 'content_blocked' });
  });

  it('treats an answer without an image as possibly billed', async () => {
    mockFetch(jsonResponse(200, { candidates: [{ content: { parts: [{ text: 'I cannot draw that' }] }, finishReason: 'STOP' }] }));
    await expect(provider().generate(baseRequest())).rejects.toMatchObject({ code: 'unavailable', maybeBilled: true });
  });

  it('maps an invalid key (400 API_KEY_INVALID) to auth without echoing Google\'s text', async () => {
    mockFetch(jsonResponse(400, { error: { code: 400, message: `API key not valid ${FAKE_KEY}`, details: [{ reason: 'API_KEY_INVALID' }] } }));
    const err = await provider().generate(baseRequest()).catch((e: Error) => e);
    expect([(err as { code?: string }).code, (err as Error).message.includes(FAKE_KEY)]).toEqual(['auth', false]);
  });

  it('maps 429 to rate_limited and an unknown model (404) to invalid_request', async () => {
    mockFetch(jsonResponse(429, {}), jsonResponse(404, { error: { status: 'NOT_FOUND' } }));
    const codes = [
      await provider().generate(baseRequest()).catch((e: { code: string }) => e.code),
      await provider().generate(baseRequest()).catch((e: { code: string }) => e.code),
    ];
    expect(codes).toEqual(['rate_limited', 'invalid_request']);
  });

  it('treats a gateway timeout as possibly billed', async () => {
    mockFetch(jsonResponse(504, {}));
    await expect(provider().generate(baseRequest())).rejects.toMatchObject({ code: 'unavailable', maybeBilled: true });
  });

  it('treats a connection refused before sending as not billed', async () => {
    mockFetch(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
    await expect(provider().generate(baseRequest())).rejects.toMatchObject({ code: 'unavailable', maybeBilled: false });
  });
});

describe('GeminiImageProvider.listModels', () => {
  it('returns only image models that answer generateContent, sorted', async () => {
    mockFetch(jsonResponse(200, { models: [
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: `models/${NB3}`, supportedGenerationMethods: ['generateContent'] },
      { name: `models/${LITE}`, supportedGenerationMethods: ['generateContent'] },
      { name: 'models/imagen-5.0-generate', supportedGenerationMethods: ['predict'] },
      { name: 'models/nano-banana-pro-preview', supportedGenerationMethods: ['generateContent'] },
    ] }));
    expect(await provider().listModels()).toEqual([LITE, NB3, 'nano-banana-pro-preview']);
  });

  it('reads every page', async () => {
    const fetchFn = mockFetch(
      jsonResponse(200, { models: [{ name: `models/${NB3}`, supportedGenerationMethods: ['generateContent'] }], nextPageToken: 'p2' }),
      jsonResponse(200, { models: [{ name: `models/${LITE}`, supportedGenerationMethods: ['generateContent'] }] }),
    );
    expect([await provider().listModels(), fetchFn.mock.calls.length]).toEqual([[LITE, NB3], 2]);
  });

  it('maps a rejected key to auth', async () => {
    mockFetch(jsonResponse(400, { error: { details: [{ reason: 'API_KEY_INVALID' }] } }));
    await expect(provider().listModels()).rejects.toMatchObject({ code: 'auth' });
  });

  it('refuses to send a key a header cannot carry, without repeating it', async () => {
    const fetchFn = mockFetch(jsonResponse(200, { models: [] }));
    const err = await fetchGeminiModelList(`${FAKE_KEY}\n`, { timeoutMs: 1_000 }).catch((e: Error) => e);
    expect([(err as Error).message.includes(FAKE_KEY), fetchFn.mock.calls.length]).toEqual([false, 0]);
  });
});

describe('Gemini image model rules', () => {
  it('tells image models from chat models', () => {
    const ids = ['gemini-3.1-flash-image-preview', 'nano-banana-pro-preview', 'gemini-3.8-flash', 'imagen-5.0-generate'];
    expect(ids.map(isGeminiImageModelId)).toEqual([true, true, false, false]);
    expect(ids.slice(0, 2).some(isGeminiChatModelId)).toBe(false);
  });

  it('resolves gemini/<model> refs to the Gemini adapter', () => {
    const ref = parseImageModelRef(`gemini/${NB3}`);
    expect([ref, createImageProvider('gemini', { apiKey: FAKE_KEY, baseUrl: 'https://elsewhere.example' }).id]).toEqual([{ providerId: 'gemini', model: NB3 }, 'gemini']);
  });

  it('matches preview variants to their family and unknown models to the worst case', () => {
    expect([geminiImageSpec('gemini-3-pro-image-preview').family, geminiImageSpec('gemini-nano-banana-9').family]).toEqual(['gemini-3-pro-image', '']);
  });

  it('maps quality to resolution within the model\'s sizes', () => {
    const nb3 = geminiImageSpec(NB3);
    expect([geminiImageSize(nb3, 'low'), geminiImageSize(nb3, 'medium'), geminiImageSize(nb3, 'high'), geminiImageSize(geminiImageSpec(LITE), 'high'), geminiImageSize(geminiImageSpec('gemini-2.5-flash-image'), 'high')])
      .toEqual(['1K', '1K', '2K', '1K', undefined]);
  });

  it('offers no format choice, no masks, and transparency only where supported', () => {
    const caps = [NB3, LITE].map(m => provider().capabilitiesFor(m));
    expect(caps.map(c => [c.formats.length, c.supportsMask, c.supportsTransparentBackground])).toEqual([[0, false, true], [0, false, false]]);
  });
});

describe('Gemini image pricing', () => {
  it('records image tokens at the image rate and other output at the text rate', () => {
    // Live lite edit: 1,125 prompt tokens, 1,326 output of which 1,120 image.
    const cost = recordedGeminiImageCostUsd(LITE, 1, { inputTokens: 1_125, outputTokens: 1_326, imageOutputTokens: 1_120 });
    expect(cost).toBeCloseTo((1_120 * 30 + 206 * 1.5 + 1_125 * 0.25) / 1_000_000, 9);
  });

  it('prices all output as image tokens when the split is missing', () => {
    expect(recordedGeminiImageCostUsd(LITE, 1, { inputTokens: 10, outputTokens: 1_000 })).toBeCloseTo((1_000 * 30 + 10 * 0.25) / 1_000_000, 9);
  });

  it('falls back to the estimate when usage is unreliable', () => {
    expect(recordedGeminiImageCostUsd(NB3, 0.2, { inputTokens: 10, outputTokens: 100, imageOutputTokens: 500 })).toBe(0.2);
  });

  it('estimates above the recorded cost of a typical call even without a token split', () => {
    const estimate = estimateGeminiImageCostUsd({ model: LITE, quality: 'low', inputImageCount: 0, promptChars: 8 });
    expect(estimate).toBeGreaterThan(recordedGeminiImageCostUsd(LITE, 0, { inputTokens: 13, outputTokens: 1_481 }));
  });

  it('estimates above the recorded cost of a typical call', () => {
    const estimate = estimateGeminiImageCostUsd({ model: LITE, quality: 'medium', inputImageCount: 1, promptChars: 20 });
    expect(estimate).toBeGreaterThan(recordedGeminiImageCostUsd(LITE, 0, { inputTokens: 1_125, outputTokens: 1_326, imageOutputTokens: 1_120 }));
  });

  it('estimates higher resolutions and unknown models as costlier', () => {
    const at = (model: string, quality: 'low' | 'high') => estimateGeminiImageCostUsd({ model, quality, inputImageCount: 0, promptChars: 10 });
    expect([at(NB3, 'high') > at(NB3, 'low'), at('gemini-nano-banana-9', 'low') > at('gemini-3-pro-image', 'high')]).toEqual([true, true]);
  });
});
