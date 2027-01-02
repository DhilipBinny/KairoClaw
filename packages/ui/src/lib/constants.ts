/** UI-wide constants. */

/** Spacing between reloaded messages' synthetic timestamps, so history keeps its order. */
export const HISTORY_TIMESTAMP_STEP_MS = 1000;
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

/** Shown when a message can't be sent because the chat connection is down. */
export const CHAT_NOT_CONNECTED_MESSAGE = 'Not connected. Reconnecting…';
/** Shown when a message is sent before the server confirmed the open chat. */
export const CHAT_OPENING_MESSAGE = 'Opening chat… try again in a moment.';
/** Shown when the open chat can be read but not continued. */
export const CHAT_READ_ONLY_MESSAGE = 'This chat is read-only. Start a new chat to continue.';
/** Shown when a chat's history could not be loaded. */
export const HISTORY_LOAD_FAILED_MESSAGE = 'Could not load this chat. Try again.';

/** Matches the layout breakpoint below which the chat list becomes an overlay drawer. */
export const NARROW_SCREEN_QUERY = '(max-width: 768px)';
