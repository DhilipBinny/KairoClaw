/**
 * Permanent admin API key generated in the browser during first-run setup.
 *
 * Generating it here means a lost setup response still leaves the admin with a
 * working key. The format matches the server's generated keys exactly
 * (`agw_sk_` + 32 random bytes as lowercase hex), which the setup endpoint
 * enforces.
 */

export const API_KEY_PREFIX = 'agw_sk_';
export const API_KEY_BYTES = 32;

export function generateAdminApiKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(API_KEY_BYTES));
  return API_KEY_PREFIX + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
