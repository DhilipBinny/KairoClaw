/**
 * Gemini native image adapter (POST models/{model}:generateContent with
 * responseModalities IMAGE). Input images go inline before the prompt; the
 * reply's first non-thought inline image is the result. Requests always go to
 * Google's official API with the key in a header. Gemini error text is never
 * surfaced: failures are reduced to an ImageErrorCode.
 * API reference: https://ai.google.dev/gemini-api/docs/image-generation
 */
import { GEMINI_API_BASE_URL, GEMINI_API_KEY_HEADER, GEMINI_PROVIDER_ID, isValidGeminiKeyFormat } from '../gemini.js';
import { fetchGeminiModelList } from '../gemini-list.js';
import {
  GEMINI_MAX_ERROR_BODY_BYTES, GEMINI_MAX_INLINE_IMAGE_BYTES, GEMINI_SIZE_ASPECT_RATIO,
  IMAGE_LIST_MODELS_TIMEOUT_MS, IMAGE_MAX_PROMPT_CHARS, IMAGE_REQUEST_TIMEOUT_MS,
} from './constants.js';
import {
  estimateGeminiImageCostUsd, geminiImageCapabilities, geminiImageSize, geminiImageSpec, isGeminiImageModelId,
  recordedGeminiImageCostUsd,
} from './gemini-specs.js';
import { fetchImageApi, imageError, readErrorJson, readImageJson, statusMaybeBilled } from './http.js';
import { sniffImageMime } from './mime.js';
import {
  ImageProviderError,
  type GeneratedImage, type ImageCapabilities, type ImageCostInput, type ImageErrorCode, type ImageProvider,
  type ImageProviderCredentials, type ImageRequest, type ImageResult, type ImageUsage,
} from './types.js';

const RESOURCE_PREFIX = 'models/';
const GENERATE_CONTENT_METHOD = 'generateContent';
const INVALID_KEY_REASONS = new Set(['API_KEY_INVALID', 'API_KEY_EXPIRED']);
const IMAGE_MODALITY = 'IMAGE';
/** Finish reasons that mean the image was withheld by Google's safety filters. */
const BLOCKED_FINISH_REASONS = new Set([
  'SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION',
  'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION',
]);

interface GeminiImagePart {
  text?: string;
  thought?: boolean;
  inlineData?: { mimeType?: string; data?: string };
}

interface GeminiImageResponse {
  candidates?: Array<{ content?: { parts?: GeminiImagePart[] }; finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    candidatesTokensDetails?: Array<{ modality?: string; tokenCount?: number }>;
  };
  modelVersion?: string;
}

interface GeminiErrorBody {
  error?: { details?: Array<{ reason?: string }> };
}

function validateRequest(req: ImageRequest, caps: ImageCapabilities): void {
  const images = req.images ?? [];
  if (!req.prompt.trim()) throw new ImageProviderError('invalid_request', 'Prompt is empty');
  if (req.prompt.length > IMAGE_MAX_PROMPT_CHARS) {
    throw new ImageProviderError('invalid_request', `Prompt is longer than ${IMAGE_MAX_PROMPT_CHARS} characters`);
  }
  if (images.length > caps.maxInputImages) {
    throw new ImageProviderError('invalid_request', `At most ${caps.maxInputImages} input images are supported`);
  }
  if (req.mask) throw new ImageProviderError('invalid_request', 'This image model does not support masks');
  if (req.background === 'transparent' && !caps.supportsTransparentBackground) {
    throw new ImageProviderError('invalid_request', 'This image model does not support transparent backgrounds');
  }
  if (images.reduce((sum, image) => sum + image.data.length, 0) > GEMINI_MAX_INLINE_IMAGE_BYTES) {
    throw new ImageProviderError('invalid_request', `Input images together must be under ${GEMINI_MAX_INLINE_IMAGE_BYTES / 1_000_000} MB`);
  }
}

function imageConfig(req: ImageRequest, caps: ImageCapabilities): Record<string, string> {
  const config: Record<string, string> = {};
  const aspectRatio = GEMINI_SIZE_ASPECT_RATIO[req.size];
  if (aspectRatio) config.aspectRatio = aspectRatio;
  const imageSize = geminiImageSize(geminiImageSpec(req.model), req.quality);
  if (imageSize) config.imageSize = imageSize;
  // Only models with background control accept the field; the others always return an opaque image.
  if (caps.supportsTransparentBackground && req.background !== 'auto') config.background = req.background.toUpperCase();
  return config;
}

function buildBody(req: ImageRequest, caps: ImageCapabilities): Record<string, unknown> {
  const parts = [
    ...(req.images ?? []).map(image => ({ inlineData: { mimeType: image.mimeType, data: image.data.toString('base64') } })),
    { text: req.prompt },
  ];
  const config = imageConfig(req, caps);
  return {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseModalities: [IMAGE_MODALITY],
      ...(Object.keys(config).length > 0 ? { imageConfig: config } : {}),
    },
  };
}

function codeForStatus(status: number, body: GeminiErrorBody | null): ImageErrorCode {
  const reasons = (body?.error?.details ?? []).map(d => d.reason ?? '');
  if (status === 401 || status === 403 || reasons.some(r => INVALID_KEY_REASONS.has(r))) return 'auth';
  if (status === 429) return 'rate_limited';
  if (status >= 400 && status < 500) return 'invalid_request';
  return 'unavailable';
}

function firstImage(parts: GeminiImagePart[]): GeneratedImage | null {
  for (const part of parts) {
    if (part.thought || !part.inlineData?.data) continue;
    const data = Buffer.from(part.inlineData.data, 'base64');
    const mimeType = sniffImageMime(data);
    if (mimeType) return { data, mimeType };
  }
  return null;
}

/**
 * Token counts from usageMetadata. The image/text split is only trusted when
 * Gemini reports a positive IMAGE count; otherwise all output is priced as
 * image tokens, the higher rate.
 */
function toUsage(meta: GeminiImageResponse['usageMetadata']): ImageUsage {
  const imageTokens = (meta?.candidatesTokensDetails ?? [])
    .filter(d => d.modality === IMAGE_MODALITY)
    .reduce((sum, d) => sum + (Number(d.tokenCount) || 0), 0);
  return {
    inputTokens: Number(meta?.promptTokenCount) || 0,
    outputTokens: (Number(meta?.candidatesTokenCount) || 0) + (Number(meta?.thoughtsTokenCount) || 0),
    ...(imageTokens > 0 ? { imageOutputTokens: imageTokens } : {}),
  };
}

/** True when Gemini reports output or thinking tokens, which are billed even if no image came back. */
function producedOutput(meta: GeminiImageResponse['usageMetadata']): boolean {
  return (Number(meta?.candidatesTokenCount) || 0) + (Number(meta?.thoughtsTokenCount) || 0) > 0;
}

function toResult(body: GeminiImageResponse, req: ImageRequest): ImageResult {
  // A blocked request is billed only for any output or thinking it produced before being stopped.
  const billedOutput = producedOutput(body.usageMetadata);
  if (body.promptFeedback?.blockReason) throw imageError('content_blocked', undefined, billedOutput);
  const candidate = body.candidates?.[0];
  const image = firstImage(candidate?.content?.parts ?? []);
  if (!image) {
    if (BLOCKED_FINISH_REASONS.has(candidate?.finishReason ?? '')) throw imageError('content_blocked', undefined, billedOutput);
    // The model answered without an image (or an unreadable one); the call was still billed.
    throw imageError('unavailable', undefined, true);
  }
  return {
    images: [image],
    model: typeof body.modelVersion === 'string' && body.modelVersion ? body.modelVersion : req.model,
    usage: toUsage(body.usageMetadata),
  };
}

export class GeminiImageProvider implements ImageProvider {
  readonly id = GEMINI_PROVIDER_ID;
  private readonly apiKey: string;

  constructor(credentials: ImageProviderCredentials) {
    this.apiKey = credentials.apiKey;
  }

  capabilitiesFor(model: string): ImageCapabilities {
    return geminiImageCapabilities(model);
  }

  estimateCostUsd(input: ImageCostInput): number {
    return estimateGeminiImageCostUsd(input);
  }

  recordedCostUsd(model: string, estimateUsd: number, usage: ImageUsage): number {
    return recordedGeminiImageCostUsd(model, estimateUsd, usage);
  }

  async generate(req: ImageRequest): Promise<ImageResult> {
    const caps = this.capabilitiesFor(req.model);
    validateRequest(req, caps);
    this.requireKey();
    const res = await fetchImageApi(`${GEMINI_API_BASE_URL}/models/${encodeURIComponent(req.model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [GEMINI_API_KEY_HEADER]: this.apiKey },
      body: JSON.stringify(buildBody(req, caps)),
    }, { signal: req.signal, timeoutMs: IMAGE_REQUEST_TIMEOUT_MS, billable: true });
    if (!res.ok) {
      const code = codeForStatus(res.status, await readErrorJson<GeminiErrorBody>(res, GEMINI_MAX_ERROR_BODY_BYTES));
      throw imageError(code, res.status, statusMaybeBilled(res.status, true));
    }
    return toResult(await readImageJson<GeminiImageResponse>(res, true), req);
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    this.requireKey();
    let models;
    try {
      models = await fetchGeminiModelList(this.apiKey, { timeoutMs: IMAGE_LIST_MODELS_TIMEOUT_MS, signal });
    } catch (e) {
      const status = (e as { status?: unknown }).status;
      throw typeof status === 'number' ? imageError(codeForStatus(status, null), status) : imageError('unavailable');
    }
    return models
      .filter(m => m.supportedGenerationMethods?.includes(GENERATE_CONTENT_METHOD))
      .map(m => (m.name ?? '').replace(RESOURCE_PREFIX, ''))
      .filter(isGeminiImageModelId)
      .sort();
  }

  /** A key with characters a header cannot carry would make fetch echo it in an error. */
  private requireKey(): void {
    if (!this.apiKey || !isValidGeminiKeyFormat(this.apiKey)) throw imageError('not_configured');
  }
}
