/**
 * Gemini models.list with paging, shared by chat model refresh and the image
 * model picker. Throws a GeminiApiError (401 for a bad key) on an HTTP error.
 */
import { GEMINI_API_BASE_URL, GEMINI_API_KEY_HEADER, GeminiApiError, geminiError, isValidGeminiKeyFormat } from './gemini.js';
import type { GeminiModelInfo } from './gemini-models.js';

/** The API's largest page size. */
export const GEMINI_LIST_PAGE_SIZE = 1_000;
/** Pages read at most; the full list fits in one page today. */
export const GEMINI_LIST_MAX_PAGES = 5;

interface GeminiListResponse {
  models?: GeminiModelInfo[];
  nextPageToken?: string;
}

export interface GeminiListOptions {
  /** Per-page timeout. */
  timeoutMs: number;
  signal?: AbortSignal;
}

const HTTP_BAD_REQUEST = 400;

/** Every model the key can see, as Google returns them (`models/<id>` names). */
export async function fetchGeminiModelList(apiKey: string, options: GeminiListOptions): Promise<GeminiModelInfo[]> {
  // A key with characters a header cannot carry would make fetch repeat it in its error.
  if (!isValidGeminiKeyFormat(apiKey)) throw new GeminiApiError(HTTP_BAD_REQUEST, 'The Gemini API key is not valid');
  const models: GeminiModelInfo[] = [];
  let pageToken = '';
  for (let page = 0; page < GEMINI_LIST_MAX_PAGES; page++) {
    const query = new URLSearchParams({ pageSize: String(GEMINI_LIST_PAGE_SIZE), ...(pageToken ? { pageToken } : {}) });
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const resp = await fetch(`${GEMINI_API_BASE_URL}/models?${query}`, {
      headers: { [GEMINI_API_KEY_HEADER]: apiKey },
      redirect: 'error',
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
    if (!resp.ok) throw await geminiError(resp);
    const data = await resp.json() as GeminiListResponse;
    models.push(...(data.models ?? []));
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  return models;
}
