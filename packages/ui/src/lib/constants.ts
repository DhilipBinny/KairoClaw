/** UI-wide constants. */

/** localStorage key holding the signed-in account's API key. */
export const API_KEY_STORAGE_KEY = 'agw_api_key';
/** Pre-account-scoping localStorage key for the last open chat. Read once as a hint. */
export const LEGACY_SESSION_KEY_STORAGE_KEY = 'agw_session_key';
/** Prefix of the per-account localStorage key for the last open chat. */
export const SESSION_KEY_STORAGE_PREFIX = 'agw_session_key:';
/** Chat key used when an account has no saved chat. */
export const DEFAULT_SESSION_KEY = 'main';

/** First reconnect delay after a dropped chat connection. */
export const WS_RECONNECT_INITIAL_MS = 1_000;
/** Longest delay between chat reconnect attempts. */
export const WS_RECONNECT_MAX_MS = 30_000;
/** Messages loaded when a chat is opened over the socket. */
export const CHAT_HISTORY_LIMIT = 50;
