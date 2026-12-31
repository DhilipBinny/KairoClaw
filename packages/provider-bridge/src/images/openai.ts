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
  OPENAI_DEFAULT_BASE_URL, OPENAI_MAX_INPUT_IMAGES, IMAGE_SIZES,
  IMAGE_MAX_PROMPT_CHARS, IMAGE_MAX_INPUT_BYTES,
  IMAGE_REQUEST_TIMEOUT_MS, IMAGE_LIST_MODELS_TIMEOUT_MS, IMAGE_LOOPBACK_HOSTS, IMAGE_MAX_ERROR_BODY_BYTES,
} from './constants.js';
import { fetchImageApi, imageError, readErrorJson, readImageJson, statusMaybeBilled } from './http.js';
import { sniffImageMime } from './mime.js';
import { isOpenAIImageModelId } from './models.js';
import { estimateImageCostUsd, recordedImageCostUsd } from './pricing.js';
import {
  ImageProviderError,
  type ImageCapabilities, type ImageCostInput, type ImageInput, type ImageProvider, type ImageProviderCredentials,
  type ImageRequest, type ImageResult, type ImageErrorCode, type ImageUsage,
} from './types.js';

const CAPABILITIES: ImageCapabilities = {
  maxInputImages: OPENAI_MAX_INPUT_IMAGES,
  supportsMask: true,
  supportsTransparentBackground: true,
  formats: ['png', 'jpeg', 'webp'],
  sizes: IMAGE_SIZES,
};

const DEFAULT_FORMAT = 'png';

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
  if (req.background === 'transparent' && !TRANSPARENT_FORMATS.has(req.format ?? DEFAULT_FORMAT)) {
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
    output_format: req.format ?? DEFAULT_FORMAT,
    background: req.background,
  };
  if (req.safetyIdentifier) body.safety_identifier = req.safetyIdentifier;
  const images = req.images ?? [];
  if (images.length > 0) {
    body.images = images.map(image => ({ image_url: toDataUrl(image) }));
    if (req.mask) body.mask = { image_url: toDataUrl(req.mask) };
    // Some edits are kept by OpenAI for follow-up requests unless told otherwise; user images stay unsaved.
    body.store = false;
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

/** A custom endpoint must use HTTPS, except on this machine; the API key and images travel in the request. */
export function isAllowedImageBaseUrl(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return url.protocol === 'https:' || (url.protocol === 'http:' && IMAGE_LOOPBACK_HOSTS.has(url.hostname));
  } catch {
    return false;
  }
}

export class OpenAIImageProvider implements ImageProvider {
  readonly id = 'openai';
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(credentials: ImageProviderCredentials) {
    this.apiKey = credentials.apiKey;
    this.baseUrl = (credentials.baseUrl || OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, '');
  }

  capabilitiesFor(): ImageCapabilities {
    return CAPABILITIES;
  }

  estimateCostUsd(input: ImageCostInput): number {
    return estimateImageCostUsd(input);
  }

  recordedCostUsd(_model: string, estimateUsd: number, usage: ImageUsage): number {
    return recordedImageCostUsd(estimateUsd, usage);
  }

  async generate(req: ImageRequest): Promise<ImageResult> {
    validateRequest(req);
    const endpoint = (req.images?.length ?? 0) > 0 ? 'images/edits' : 'images/generations';
    const res = await this.post(endpoint, buildBody(req), req.signal);
    const body = await readImageJson<OpenAIImageResponse>(res, true);
    return this.toResult(body, req);
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await this.request('models', { method: 'GET' }, signal, IMAGE_LIST_MODELS_TIMEOUT_MS, false);
    const body = await readImageJson<{ data?: Array<{ id?: unknown }> }>(res, false);
    return (body.data ?? [])
      .map(m => (typeof m.id === 'string' ? m.id : ''))
      .filter(isOpenAIImageModelId)
      .sort();
  }

  private post(endpoint: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    return this.request(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, signal, IMAGE_REQUEST_TIMEOUT_MS, true);
  }

  /** `billable` marks generation requests: failures after they were sent may still have been charged. */
  private async request(
    endpoint: string, init: RequestInit, signal: AbortSignal | undefined, timeoutMs: number, billable: boolean,
  ): Promise<Response> {
    if (!this.apiKey || !isAllowedImageBaseUrl(this.baseUrl)) throw imageError('not_configured');
    const res = await fetchImageApi(`${this.baseUrl}/${endpoint}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${this.apiKey}` },
    }, { signal, timeoutMs, billable });
    if (!res.ok) {
      const code = codeForStatus(res.status, await readErrorJson<OpenAIErrorBody>(res, IMAGE_MAX_ERROR_BODY_BYTES));
      throw imageError(code, res.status, statusMaybeBilled(res.status, billable));
    }
    return res;
  }

  private toResult(body: OpenAIImageResponse, req: ImageRequest): ImageResult {
    const images = (body.data ?? []).flatMap(item => {
      if (!item.b64_json) return [];
      const data = Buffer.from(item.b64_json, 'base64');
      const mimeType = sniffImageMime(data);
      return mimeType ? [{ data, mimeType }] : [];
    });
    // A 200 with no usable image was still generated, and billed, by the provider.
    if (images.length === 0) throw imageError('unavailable', undefined, true);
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
