/**
 * Conversation keys for the REST chat API.
 *
 * Every account has a default conversation, `api:<accountId>`. A client may
 * keep separate conversations by sending its own key, a short token that
 * becomes `api:<accountId>:<key>`. Keys are always bound to the calling
 * account, so one account can never reach another account's conversation.
 */

/** Channel prefix of every REST conversation key. */
export const API_CHAT_PREFIX = 'api:';

/** A client-chosen conversation key: letters, digits, `_`, `-` and `.`, up to 64 characters. */
export const API_SESSION_KEY_FORMAT = /^[A-Za-z0-9_.-]{1,64}$/;

/** Longest model reference a request may name. */
export const API_MODEL_MAX_LENGTH = 200;

/** The default conversation of an account. */
export function defaultApiChatId(accountId: string): string {
  return `${API_CHAT_PREFIX}${accountId}`;
}

/**
 * The conversation a request addresses, or null when the requested id is not
 * one this account may use. Accepts nothing (default conversation), the
 * default id itself, a bare key, or a key id previously returned to this account.
 */
export function resolveApiChatId(accountId: string, requested: string | undefined): string | null {
  const base = defaultApiChatId(accountId);
  if (requested === undefined || requested === base) return base;
  const key = requested.startsWith(`${base}:`) ? requested.slice(base.length + 1) : requested;
  return API_SESSION_KEY_FORMAT.test(key) ? `${base}:${key}` : null;
}
