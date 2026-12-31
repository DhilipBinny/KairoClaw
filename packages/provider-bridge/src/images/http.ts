/**
 * Request plumbing shared by the image adapters: size-capped body reads,
 * timeouts, and the rule for when a failed generation may still have been
 * billed. Provider error text is never surfaced; each adapter maps failures
 * to an ImageErrorCode and these messages.
 */
import { IMAGE_MAX_RESPONSE_BYTES } from './constants.js';
import { ImageProviderError, type ImageErrorCode } from './types.js';

export const IMAGE_ERROR_MESSAGES: Record<ImageErrorCode, string> = {
  not_configured: 'Image generation is not configured',
  auth: 'The image provider rejected the API key',
  rate_limited: 'The image provider is rate limiting requests; try again shortly',
  content_blocked: 'The request was blocked by the image provider\'s safety system',
  invalid_request: 'The image provider rejected the request',
  timeout: 'The image provider took too long to respond',
  unavailable: 'The image provider is unavailable right now',
};

/**
 * Gateway errors from a proxy in front of the provider: the upstream request
 * may still have completed and been billed.
 */
const AMBIGUOUS_GATEWAY_STATUSES = new Set([502, 504]);

/** Network errors raised before the request left this machine, so nothing can have been billed. */
const PRE_SEND_NETWORK_CODES = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

export function imageError(code: ImageErrorCode, status?: number, maybeBilled = false): ImageProviderError {
  return new ImageProviderError(code, IMAGE_ERROR_MESSAGES[code], status, maybeBilled);
}

function isAbort(e: unknown): boolean {
  return e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError');
}

function networkCode(e: unknown): string {
  const cause = (e as { cause?: { code?: unknown } } | undefined)?.cause;
  return typeof cause?.code === 'string' ? cause.code : '';
}

/** Whether a failed HTTP status on a generation request may still have been billed. */
export function statusMaybeBilled(status: number, billable: boolean): boolean {
  return billable && AMBIGUOUS_GATEWAY_STATUSES.has(status);
}

/** Read a response body as text, stopping once it passes the size limit instead of buffering it all. */
export async function readCapped(res: Response, limit: number): Promise<string> {
  if (!res.body) return '';
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > limit) {
    await res.body.cancel();
    throw new Error('response too large');
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error('response too large');
    }
    chunks.push(value);
  }
  // TextDecoder drops a leading byte-order mark, as Response.text() does.
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
}

/** Parse a small error body, or null when it is missing, too large or not JSON. */
export async function readErrorJson<T>(res: Response, limit: number): Promise<T | null> {
  try {
    return JSON.parse(await readCapped(res, limit)) as T;
  } catch {
    return null;
  }
}

export interface ImageFetchOptions {
  signal?: AbortSignal;
  timeoutMs: number;
  /** Generation requests: a failure after sending may still have been charged. */
  billable: boolean;
}

/**
 * fetch with a timeout and no redirects (the key travels in a header). Network
 * failures become ImageProviderErrors; HTTP error statuses are returned for the
 * adapter to classify.
 */
export async function fetchImageApi(url: string, init: RequestInit, options: ImageFetchOptions): Promise<Response> {
  // Cancelled before sending: nothing reached the provider, so nothing was billed.
  if (options.signal?.aborted) throw imageError('timeout');
  const timeout = AbortSignal.timeout(options.timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      redirect: 'error',
    });
  } catch (e) {
    const sent = options.billable && !PRE_SEND_NETWORK_CODES.has(networkCode(e));
    throw imageError(isAbort(e) ? 'timeout' : 'unavailable', undefined, sent);
  }
}

/** Parse a successful JSON response; an unreadable body after a generation may still have been billed. */
export async function readImageJson<T>(res: Response, billable: boolean): Promise<T> {
  try {
    return JSON.parse(await readCapped(res, IMAGE_MAX_RESPONSE_BYTES)) as T;
  } catch (e) {
    throw imageError(isAbort(e) ? 'timeout' : 'unavailable', res.status, billable);
  }
}
