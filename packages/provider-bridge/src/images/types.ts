/**
 * Image generation provider contract.
 *
 * Kept separate from the chat ProviderInterface: image models have a different
 * request shape, pricing and failure modes, and a deployment may use one
 * provider for chat and another for images. Each provider gets one adapter that
 * implements ImageProvider; the image_generate tool only talks to this contract.
 */

export type ImageQuality = 'low' | 'medium' | 'high';
export type ImageSize = 'auto' | '1024x1024' | '1536x1024' | '1024x1536';
export type ImageFormat = 'png' | 'jpeg' | 'webp';
export type ImageBackground = 'auto' | 'opaque' | 'transparent';
export type ImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

export interface ImageInput {
  data: Buffer;
  mimeType: ImageMimeType;
}

export interface ImageRequest {
  /** Provider model id without the provider prefix (e.g. `gpt-image-2.6-flare`). */
  model: string;
  prompt: string;
  size: ImageSize;
  quality: ImageQuality;
  /** Requested output format. Ignored by models that choose their own format (capabilities.formats is empty). */
  format?: ImageFormat;
  background: ImageBackground;
  /** Reference images, or the image to edit first. Empty or missing = text-to-image. */
  images?: ImageInput[];
  /** PNG with an alpha channel, same size as images[0]; transparent pixels mark the area to change. */
  mask?: ImageInput;
  /** Opaque per-user tag passed to the provider for abuse attribution (never the user's name or email). */
  safetyIdentifier?: string;
  signal?: AbortSignal;
}

export interface GeneratedImage {
  data: Buffer;
  mimeType: ImageMimeType;
}

export interface ImageUsage {
  inputTokens: number;
  /** All output tokens, including any text or thinking tokens. */
  outputTokens: number;
  /** The image part of outputTokens, when the provider reports the split; the rest is priced as text. */
  imageOutputTokens?: number;
}

export interface ImageResult {
  images: GeneratedImage[];
  /** Model the provider reports having used (may be a dated snapshot). */
  model: string;
  usage: ImageUsage;
}

export interface ImageCapabilities {
  maxInputImages: number;
  supportsMask: boolean;
  supportsTransparentBackground: boolean;
  /** Formats that can be requested; empty when the model picks its own (the result reports the real type). */
  formats: readonly ImageFormat[];
  sizes: readonly ImageSize[];
}

export interface ImageCostInput {
  /** Provider model id without the provider prefix. */
  model: string;
  quality: ImageQuality;
  inputImageCount: number;
  promptChars: number;
}

export interface ImageProvider {
  /** Provider id as used in model refs (`openai` in `openai/gpt-image-2.6-flare`). */
  readonly id: string;
  /** What this model can do; options outside it are refused before any money is reserved. */
  capabilitiesFor(model: string): ImageCapabilities;
  /** Worst-case cost of one image, reserved against the spending cap before the call. */
  estimateCostUsd(input: ImageCostInput): number;
  /** Cost to record after a call, from the reported usage; falls back to the estimate when usage looks unreliable. */
  recordedCostUsd(model: string, estimateUsd: number, usage: ImageUsage): number;
  /** Text-to-image when request.images is empty, otherwise edit / reference-conditioned generation. */
  generate(request: ImageRequest): Promise<ImageResult>;
  /** Image model ids this account can use, for the admin model picker. */
  listModels(signal?: AbortSignal): Promise<string[]>;
}

export interface ImageProviderCredentials {
  apiKey: string;
  /** Custom address; only providers that allow one (OpenAI) read it. */
  baseUrl?: string;
}

/** Failure categories the tool maps to user-facing messages. Provider error text is never surfaced. */
export type ImageErrorCode =
  | 'not_configured'
  | 'auth'
  | 'rate_limited'
  | 'content_blocked'
  | 'invalid_request'
  | 'timeout'
  | 'unavailable';

export class ImageProviderError extends Error {
  constructor(
    readonly code: ImageErrorCode,
    message: string,
    /** HTTP status from the provider, when there was one. For logs only. */
    readonly status?: number,
    /**
     * True when the request reached the provider and may have been completed and
     * billed even though no usable image came back (timeout, dropped connection,
     * unreadable response). The caller should count the cost and not retry blindly.
     */
    readonly maybeBilled = false,
  ) {
    super(message);
    this.name = 'ImageProviderError';
  }
}
