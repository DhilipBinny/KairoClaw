/**
 * OpenAI GPT image adapter (POST /images/generations and /images/edits, JSON bodies).
 *
 * Plain fetch instead of the SDK: the JSON edits variant (`images: [{ image_url }]`)
 * is newer than the bundled SDK, and owning the request keeps error handling
 * strict. OpenAI error bodies are never surfaced: a 401 message echoes part of
 * the API key, so every failure is reduced to an ImageErrorCode.
 * API reference: https://developers.openai.com/api/reference/resources/images
 */
import {
  OPENAI_DEFAULT_BASE_URL, OPENAI_IMAGE_MODEL_PREFIX, OPENAI_MAX_INPUT_IMAGES,
  IMAGE_MAX_PROMPT_CHARS, IMAGE_MAX_INPUT_BYTES, IMAGE_MAX_RESPONSE_BYTES,
  IMAGE_REQUEST_TIMEOUT_MS, IMAGE_LIST_MODELS_TIMEOUT_MS,
} from './constants.js';
import { sniffImageMime } from './mime.js';
import {
  ImageProviderError,
  type ImageCapabilities, type ImageInput, type ImageProvider, type ImageProviderCredentials,
  type ImageRequest, type ImageResult, type ImageErrorCode,
} from './types.js';

const CAPABILITIES: ImageCapabilities = {
  maxInputImages: OPENAI_MAX_INPUT_IMAGES,
  supportsMask: true,
  supportsTransparentBackground: true,
  formats: ['png', 'jpeg', 'webp'],
  sizes: ['auto', '1024x1024', '1536x1024', '1024x1536'],
};

/** Formats that can carry an alpha channel. */
const TRANSPARENT_FORMATS = new Set(['png', 'webp']);

const MODERATION_CODES = new Set(['moderation_blocked', 'content_policy_violation']);

interface OpenAIImageResponse {
  data?: Array<{ b64_json?: string }>;
  model?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
}

interface OpenAIErrorBody {
  error?: { code?: string | null; type?: string | null };
}

function toDataUrl(image: ImageInput): string {
  return `data:${image.mimeType};base64,${image.data.toString('base64')}`;
}

function validateRequest(req: ImageRequest): void {
  const images = req.images ?? [];
  if (!req.prompt.trim()) throw new ImageProviderError('invalid_request', 'Prompt is empty');
  if (req.prompt.length > IMAGE_MAX_PROMPT_CHARS) {
    throw new ImageProviderError('invalid_request', `Prompt is longer than ${IMAGE_MAX_PROMPT_CHARS} characters`);
  }
  if (images.length > OPENAI_MAX_INPUT_IMAGES) {
    throw new ImageProviderError('invalid_request', `At most ${OPENAI_MAX_INPUT_IMAGES} input images are supported`);
  }
  if (req.mask && images.length === 0) {
    throw new ImageProviderError('invalid_request', 'A mask needs an image to edit');
  }
  if (req.mask && req.mask.mimeType !== 'image/png') {
    throw new ImageProviderError('invalid_request', 'The mask must be a PNG with transparency');
  }
  if (req.background === 'transparent' && !TRANSPARENT_FORMATS.has(req.format)) {
    throw new ImageProviderError('invalid_request', 'A transparent background needs PNG or WebP output');
  }
  for (const image of [...images, ...(req.mask ? [req.mask] : [])]) {
    if (image.data.length > IMAGE_MAX_INPUT_BYTES) {
      throw new ImageProviderError('invalid_request', `Input images must be under ${IMAGE_MAX_INPUT_BYTES / (1024 * 1024)} MB`);
    }
  }
}

function buildBody(req: ImageRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: req.model,
    prompt: req.prompt,
    n: 1,
    size: req.size,
    quality: req.quality,
    output_format: req.format,
    background: req.background,
  };
  if (req.safetyIdentifier) body.safety_identifier = req.safetyIdentifier;
  const images = req.images ?? [];
  if (images.length > 0) {
    body.images = images.map(image => ({ image_url: toDataUrl(image) }));
    if (req.mask) body.mask = { image_url: toDataUrl(req.mask) };
  }
  return body;
}

function codeForStatus(status: number, errorBody: OpenAIErrorBody | null): ImageErrorCode {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limited';
  const code = errorBody?.error?.code ?? '';
  if (status === 400 && (MODERATION_CODES.has(code) || errorBody?.error?.type === 'image_generation_user_error')) {
    return 'content_blocked';
  }
  if (status >= 400 && status < 500) return 'invalid_request';
  return 'unavailable';
}

const MESSAGES: Record<ImageErrorCode, string> = {
  not_configured: 'Image generation is not configured',
  auth: 'The image provider rejected the API key',
  rate_limited: 'The image provider is rate limiting requests; try again shortly',
  content_blocked: 'The request was blocked by the image provider\'s safety system',
  invalid_request: 'The image provider rejected the request',
  timeout: 'The image provider took too long to respond',
  unavailable: 'The image provider is unavailable right now',
};

async function readErrorBody(res: Response): Promise<OpenAIErrorBody | null> {
  try {
    return await res.json() as OpenAIErrorBody;
  } catch {
    return null;
  }
}

function isAbort(e: unknown): boolean {
  return e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError');
}

export class OpenAIImageProvider implements ImageProvider {
  readonly id = 'openai';
  readonly capabilities = CAPABILITIES;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(credentials: ImageProviderCredentials) {
    this.apiKey = credentials.apiKey;
    this.baseUrl = (credentials.baseUrl || OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, '');
  }

  async generate(req: ImageRequest): Promise<ImageResult> {
    validateRequest(req);
    const endpoint = (req.images?.length ?? 0) > 0 ? 'images/edits' : 'images/generations';
    const res = await this.post(endpoint, buildBody(req), req.signal);
    const body = await this.readJson<OpenAIImageResponse>(res);
    return this.toResult(body, req);
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await this.request('models', { method: 'GET' }, signal, IMAGE_LIST_MODELS_TIMEOUT_MS);
    const body = await this.readJson<{ data?: Array<{ id?: unknown }> }>(res);
    return (body.data ?? [])
      .map(m => (typeof m.id === 'string' ? m.id : ''))
      .filter(id => id.startsWith(OPENAI_IMAGE_MODEL_PREFIX))
      .sort();
  }

  private post(endpoint: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    return this.request(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, signal, IMAGE_REQUEST_TIMEOUT_MS);
  }

  private async request(endpoint: string, init: RequestInit, signal: AbortSignal | undefined, timeoutMs: number): Promise<Response> {
    if (!this.apiKey) throw new ImageProviderError('not_configured', MESSAGES.not_configured);
    const timeout = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/${endpoint}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${this.apiKey}` },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: 'error',
      });
    } catch (e) {
      if (isAbort(e)) throw new ImageProviderError('timeout', MESSAGES.timeout);
      throw new ImageProviderError('unavailable', MESSAGES.unavailable);
    }
    if (!res.ok) {
      const code = codeForStatus(res.status, await readErrorBody(res));
      throw new ImageProviderError(code, MESSAGES[code], res.status);
    }
    return res;
  }

  private async readJson<T>(res: Response): Promise<T> {
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > IMAGE_MAX_RESPONSE_BYTES) {
      throw new ImageProviderError('unavailable', MESSAGES.unavailable, res.status);
    }
    try {
      const text = await res.text();
      if (text.length > IMAGE_MAX_RESPONSE_BYTES) throw new Error('response too large');
      return JSON.parse(text) as T;
    } catch (e) {
      if (isAbort(e)) throw new ImageProviderError('timeout', MESSAGES.timeout);
      throw new ImageProviderError('unavailable', MESSAGES.unavailable, res.status);
    }
  }

  private toResult(body: OpenAIImageResponse, req: ImageRequest): ImageResult {
    const images = (body.data ?? []).flatMap(item => {
      if (!item.b64_json) return [];
      const data = Buffer.from(item.b64_json, 'base64');
      const mimeType = sniffImageMime(data);
      return mimeType ? [{ data, mimeType }] : [];
    });
    if (images.length === 0) throw new ImageProviderError('unavailable', MESSAGES.unavailable);
    return {
      images,
      model: typeof body.model === 'string' && body.model ? body.model : req.model,
      usage: {
        inputTokens: Number(body.usage?.input_tokens) || 0,
        outputTokens: Number(body.usage?.output_tokens) || 0,
      },
    };
  }
}
