import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  OpenAIImageProvider, ImageProviderError, parseImageModelRef, estimateImageCostUsd, recordedImageCostUsd,
  sniffImageMime, type ImageRequest,
} from '../index.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);
const FAKE_KEY = 'sk-test-secret-value-1234';

function baseRequest(overrides: Partial<ImageRequest> = {}): ImageRequest {
  return {
    model: 'gpt-image-2.6-flare', prompt: 'a red bicycle', size: '1024x1024',
    quality: 'medium', format: 'png', background: 'auto', ...overrides,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function okImage(): Response {
  return jsonResponse(200, {
    data: [{ b64_json: PNG.toString('base64') }],
    model: 'gpt-image-2.6-flare-2026-11-01',
    usage: { input_tokens: 20, output_tokens: 1449 },
  });
}

function mockFetch(response: Response | Error) {
  const fn = vi.fn(async (_url: string, _init?: RequestInit) => {
    if (response instanceof Error) throw response;
    return response;
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function sentBody(fn: ReturnType<typeof mockFetch>): Record<string, unknown> {
  const init = fn.mock.calls[0]![1] as RequestInit;
  return JSON.parse(init.body as string) as Record<string, unknown>;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('OpenAIImageProvider.generate', () => {
  it('posts a text-to-image request to /images/generations with one image', async () => {
    const fetchFn = mockFetch(okImage());
    await new OpenAIImageProvider({ apiKey: FAKE_KEY }).generate(baseRequest());
    expect(fetchFn.mock.calls[0]![0]).toBe('https://api.openai.com/v1/images/generations');
    expect(sentBody(fetchFn)).toMatchObject({ model: 'gpt-image-2.6-flare', n: 1, size: '1024x1024', quality: 'medium', output_format: 'png' });
  });

  it('sends the key only in the Authorization header', async () => {
    const fetchFn = mockFetch(okImage());
    await new OpenAIImageProvider({ apiKey: FAKE_KEY }).generate(baseRequest());
    const init = fetchFn.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(init.body as string).not.toContain(FAKE_KEY);
  });

  it('uses /images/edits with data URLs when images and a mask are given', async () => {
    const fetchFn = mockFetch(okImage());
    await new OpenAIImageProvider({ apiKey: FAKE_KEY }).generate(baseRequest({
      images: [{ data: JPEG, mimeType: 'image/jpeg' }],
      mask: { data: PNG, mimeType: 'image/png' },
    }));
    const body = sentBody(fetchFn);
    expect(fetchFn.mock.calls[0]![0]).toBe('https://api.openai.com/v1/images/edits');
    expect(body.images).toEqual([{ image_url: `data:image/jpeg;base64,${JPEG.toString('base64')}` }]);
    expect(body.mask).toEqual({ image_url: `data:image/png;base64,${PNG.toString('base64')}` });
  });

  it('honours a custom base URL without a trailing slash', async () => {
    const fetchFn = mockFetch(okImage());
    await new OpenAIImageProvider({ apiKey: FAKE_KEY, baseUrl: 'https://proxy.example/v1/' }).generate(baseRequest());
    expect(fetchFn.mock.calls[0]![0]).toBe('https://proxy.example/v1/images/generations');
  });

  it('returns the decoded image, reported model and usage', async () => {
    mockFetch(okImage());
    const result = await new OpenAIImageProvider({ apiKey: FAKE_KEY }).generate(baseRequest());
    expect(result).toMatchObject({ model: 'gpt-image-2.6-flare-2026-11-01', usage: { inputTokens: 20, outputTokens: 1449 } });
    expect(result.images[0]!.mimeType).toBe('image/png');
  });

  it('never surfaces the provider error text, which can echo the key', async () => {
    mockFetch(jsonResponse(401, { error: { message: `Incorrect API key provided: ${FAKE_KEY}`, code: 'invalid_api_key' } }));
    const err = await new OpenAIImageProvider({ apiKey: FAKE_KEY }).generate(baseRequest()).then(
      () => { throw new Error('expected a failure'); },
      (e: unknown) => e as ImageProviderError,
    );
    expect(err).toMatchObject({ code: 'auth', status: 401 });
    expect(err.message).not.toContain(FAKE_KEY);
  });

  it('maps a moderation rejection to content_blocked', async () => {
    mockFetch(jsonResponse(400, { error: { code: 'moderation_blocked', type: 'image_generation_user_error' } }));
    await expect(new OpenAIImageProvider({ apiKey: FAKE_KEY }).generate(baseRequest())).rejects.toMatchObject({ code: 'content_blocked' });
  });

  it('maps 429 to rate_limited', async () => {
    mockFetch(jsonResponse(429, { error: { code: 'rate_limit_exceeded' } }));
    await expect(new OpenAIImageProvider({ apiKey: FAKE_KEY }).generate(baseRequest())).rejects.toMatchObject({ code: 'rate_limited' });
  });

  it('maps 5xx to unavailable', async () => {
    mockFetch(jsonResponse(503, {}));
    await expect(new OpenAIImageProvider({ apiKey: FAKE_KEY }).generate(baseRequest())).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('maps an aborted request to timeout', async () => {
    mockFetch(Object.assign(new Error('aborted'), { name: 'TimeoutError' }));
    await expect(new OpenAIImageProvider({ apiKey: FAKE_KEY }).generate(baseRequest())).rejects.toMatchObject({ code: 'timeout' });
  });

  it('treats a response without image data as unavailable', async () => {
    mockFetch(jsonResponse(200, { data: [] }));
    await expect(new OpenAIImageProvider({ apiKey: FAKE_KEY }).generate(baseRequest())).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('rejects a transparent background with JPEG output before calling the provider', async () => {
    const fetchFn = mockFetch(okImage());
    await expect(new OpenAIImageProvider({ apiKey: FAKE_KEY }).generate(baseRequest({ background: 'transparent', format: 'jpeg' })))
      .rejects.toMatchObject({ code: 'invalid_request' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects a mask without an image to edit', async () => {
    mockFetch(okImage());
    await expect(new OpenAIImageProvider({ apiKey: FAKE_KEY }).generate(baseRequest({ mask: { data: PNG, mimeType: 'image/png' } })))
      .rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('refuses to call the provider without a key', async () => {
    const fetchFn = mockFetch(okImage());
    await expect(new OpenAIImageProvider({ apiKey: '' }).generate(baseRequest())).rejects.toMatchObject({ code: 'not_configured' });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('OpenAIImageProvider.listModels', () => {
  it('returns only GPT image models, sorted', async () => {
    mockFetch(jsonResponse(200, { data: [{ id: 'gpt-4o' }, { id: 'gpt-image-2.6-sunburst' }, { id: 'gpt-image-2.6-flare' }, { id: 'whisper-1' }] }));
    const models = await new OpenAIImageProvider({ apiKey: FAKE_KEY }).listModels();
    expect(models).toEqual(['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst']);
  });
});

describe('parseImageModelRef', () => {
  it('splits a provider/model ref', () => {
    expect(parseImageModelRef('openai/gpt-image-2.6-flare')).toEqual({ providerId: 'openai', model: 'gpt-image-2.6-flare' });
  });

  it('returns null for a provider without an image adapter', () => {
    expect(parseImageModelRef('anthropic/claude-sonnet-4-6')).toBeNull();
  });

  it('returns null for an empty or malformed ref', () => {
    expect([parseImageModelRef(''), parseImageModelRef('openai/'), parseImageModelRef('gpt-image')]).toEqual([null, null, null]);
  });
});

describe('image pricing', () => {
  it('estimates more for larger sizes and input images', () => {
    expect(estimateImageCostUsd('medium', '1536x1024', 2)).toBeCloseTo(0.045 * 1.5 + 0.02, 6);
  });

  it('records at least the estimate when usage is missing', () => {
    expect(recordedImageCostUsd(0.05, { inputTokens: 0, outputTokens: 0 })).toBe(0.05);
  });

  it('records the usage-based cost when it exceeds the estimate', () => {
    expect(recordedImageCostUsd(0.01, { inputTokens: 0, outputTokens: 7024 })).toBeCloseTo(7024 * 30 / 1_000_000, 6);
  });
});

describe('sniffImageMime', () => {
  it('recognises PNG, JPEG and WebP by their bytes', () => {
    expect([sniffImageMime(PNG), sniffImageMime(JPEG), sniffImageMime(WEBP)]).toEqual(['image/png', 'image/jpeg', 'image/webp']);
  });

  it('rejects other content', () => {
    expect(sniffImageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
  });
});
