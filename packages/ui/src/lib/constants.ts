/** UI-wide constants. */

/** Spacing between reloaded messages' synthetic timestamps, so history keeps its order. */
export const HISTORY_TIMESTAMP_STEP_MS = 1000;
/** Shown when the server refuses a chat message without giving a reason. */
export const SEND_FAILED_FALLBACK = 'Message could not be sent';
/** Random bytes in a chat send's correlation id (hex-encoded, within the server's 64-character limit). */
export const CLIENT_MSG_ID_BYTES = 16;
