/**
 * Constants owned by @agw/types: values that define a shared contract used by
 * both the server and the browser UI.
 */

/** Attachment types a chat message may display (stored in message `metadata.media`). */
export const DISPLAY_MEDIA_TYPES = ['image', 'document', 'audio', 'video', 'voice'] as const;

/** Longest attachment file name shown with a chat message. */
export const DISPLAY_MEDIA_FILE_NAME_MAX = 255;

/**
 * A displayable attachment file name: one path segment, so no slash,
 * backslash or control character, and not a `.`/`..` dot segment.
 */
export const DISPLAY_MEDIA_FILE_NAME = /^(?!\.{1,2}$)[^/\\\u0000-\u001f\u007f]+$/;
