/**
 * Resolves the WhatsApp Web protocol version used when opening a Baileys socket.
 *
 * WhatsApp rejects sockets that advertise an outdated client revision with a
 * 405 before any QR code is issued, so the revision is read from WhatsApp Web
 * itself rather than trusting the default bundled with the library.
 */

import type { WAVersion } from 'baileys';

export interface WaVersionFetchResult {
  version: WAVersion;
  isLatest: boolean;
  error?: unknown;
}

export type WaVersionFetcher = () => Promise<WaVersionFetchResult>;

export type WaVersionResolution =
  | { source: 'live'; version: WAVersion }
  | { source: 'bundled'; reason: string };

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err) return String(err.message);
  return err === undefined ? 'revision not reported as latest' : String(err);
}

/**
 * Returns the live WA Web revision, or `bundled` when it cannot be confirmed —
 * in which case the caller should let the library use its own default.
 */
export async function resolveWaWebVersion(fetchVersion: WaVersionFetcher): Promise<WaVersionResolution> {
  try {
    const result = await fetchVersion();
    if (result.isLatest) return { source: 'live', version: result.version };
    return { source: 'bundled', reason: describeError(result.error) };
  } catch (err: unknown) {
    return { source: 'bundled', reason: describeError(err) };
  }
}
