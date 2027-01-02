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

/** Why the server could not use an attached file, as shown on its chip. */
export const FILE_REJECTION_MESSAGES: Record<string, string> = {
  unavailable: 'This file is no longer available. Remove it or attach it again.',
  too_many: 'Too many files for one message.',
  sign_in_required: 'Sign in to attach files.',
  image_limit: 'Too many or too large images for one message. Remove this image or send it separately.',
};
/** Most uploads running at once from one file selection. */
export const UPLOAD_CONCURRENCY = 3;
/** Why the composer can't send yet. */
export const COMPOSER_UPLOADING_MESSAGE = 'Waiting for files to finish uploading.';
export const COMPOSER_FAILED_FILE_MESSAGE = 'Retry or remove the files that failed to upload.';
export const composerTooManyMessage = (max: number): string => `At most ${max} files per message.`;
export const COMPOSER_IMAGES_MESSAGE = 'Too many or too large images for one message. Remove some or send them separately.';
export const composerTooLongMessage = (max: number): string => `Message is too long (max ${max.toLocaleString('en-US')} characters).`;

/** Picker value meaning "no per-chat choice": routing or the primary model decides. */
export const CHAT_MODEL_AUTO = 'auto';

/** Setting path: who may choose a chat's model. */
export const MODEL_CHOICE_PATH = 'agent.modelChoice';
/** Its value when unset (matches the server default). */
export const MODEL_CHOICE_DEFAULT = 'admin_only';
/** Its choices, as the admin settings page lists them. */
export const MODEL_CHOICE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'off', label: 'Nobody' },
  { value: 'admin_only', label: 'Admins only' },
  { value: 'all', label: 'Admins and users' },
];
/** Shown when a model change could not be sent. */
export const CHAT_MODEL_NOT_SENT_MESSAGE = 'Could not change the model: not connected.';
/** A model read unanswered this long stops holding back sending (the message then carries no model check). */
export const CHAT_MODEL_READ_TIMEOUT_MS = 5_000;
/** `chat.error` code: an accepted message was refused before any model call because the chat's model changed. */
export const CHAT_MODEL_CHANGED_CODE = 'model_changed';
