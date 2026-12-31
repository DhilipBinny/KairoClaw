/**
 * Gemini account helpers for the Providers page, model refresh and diagnostics.
 * The key lives only in the secrets store; requests always go to Google's
 * official API, so there is no address to configure.
 */
import type { GatewayConfig } from '@agw/types';
import {
  GEMINI_SECRETS_NAMESPACE, GeminiApiError, fetchGeminiModelList, getModelCapabilities, isValidGeminiKeyFormat, parseGeminiModels,
  type GeminiModelInfo,
} from '@agw/provider-bridge';
import type { SecretsReader } from './endpoints.js';
import { usable } from './endpoints.js';
import { GEMINI_REQUEST_TIMEOUT_MS } from '../constants.js';

/** The saved Gemini key, or '' when none is set. */
export function savedGeminiKey(secrets?: SecretsReader): string {
  return usable(secrets?.get(GEMINI_SECRETS_NAMESPACE, 'apiKey'));
}

const HTTP_BAD_REQUEST = 400;
const UNREACHABLE = 'Could not reach the Gemini API';

/**
 * A message safe to show the admin. Only Gemini's own error text is passed on;
 * other errors (network, header validation) can repeat request details.
 */
export function geminiErrorText(e: unknown): string {
  return e instanceof GeminiApiError ? e.message : UNREACHABLE;
}

/** Every model the key can see. Throws a GeminiApiError (401 for a bad key) on failure. */
export async function listGeminiModels(apiKey: string): Promise<GeminiModelInfo[]> {
  if (!isValidGeminiKeyFormat(apiKey)) {
    throw new GeminiApiError(HTTP_BAD_REQUEST, 'That does not look like an API key: it has spaces or other characters a key cannot contain');
  }
  return fetchGeminiModelList(apiKey, { timeoutMs: GEMINI_REQUEST_TIMEOUT_MS });
}

/** Chat models for the Providers page model list, sorted by id. */
export async function geminiChatModels(apiKey: string, config: GatewayConfig): Promise<Array<{ id: string; name: string; capabilities: ReturnType<typeof getModelCapabilities> }>> {
  const parsed = parseGeminiModels(await listGeminiModels(apiKey));
  return Object.entries(parsed)
    .map(([id, caps]) => ({ id, name: caps.displayName || id, capabilities: getModelCapabilities(`gemini/${id}`, config) }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Diagnostics entry for the Gemini API. */
export async function geminiDoctorCheck(secrets?: SecretsReader): Promise<{ name: string; status: string; message: string }> {
  const name = 'Gemini API';
  const key = savedGeminiKey(secrets);
  if (!key) return { name, status: 'skip', message: 'No API key configured' };
  try {
    await listGeminiModels(key);
    return { name, status: 'ok', message: 'Connected' };
  } catch (e) {
    return { name, status: 'error', message: geminiErrorText(e) };
  }
}
