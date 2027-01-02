/**
 * The display contract for attachments stored with a chat message.
 *
 * The agent loop records each reply attachment in the message's
 * `metadata.media`. The server uses this parser to decide whether an
 * attachment-only reply is shown in web chat history, and the browser UI uses
 * the same parser to render it, so a malformed entry is neither kept visible
 * nor rendered. Browser-safe: no Node APIs.
 */
import { DISPLAY_MEDIA_FILE_NAME, DISPLAY_MEDIA_FILE_NAME_MAX, DISPLAY_MEDIA_TYPES } from './constants.js';

export type DisplayMediaType = typeof DISPLAY_MEDIA_TYPES[number];

export interface DisplayAttachment {
  type: DisplayMediaType;
  fileName: string;
  /** Absent for legacy rows that did not record it. */
  mimeType?: string;
  caption?: string;
}

function toDisplayAttachment(entry: unknown): DisplayAttachment | null {
  if (!entry || typeof entry !== 'object') return null;
  const { type, fileName, mimeType, caption } = entry as Record<string, unknown>;
  if (typeof type !== 'string' || !(DISPLAY_MEDIA_TYPES as readonly string[]).includes(type)) return null;
  if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > DISPLAY_MEDIA_FILE_NAME_MAX
    || !DISPLAY_MEDIA_FILE_NAME.test(fileName)) return null;
  return {
    type: type as DisplayMediaType,
    fileName,
    ...(typeof mimeType === 'string' && mimeType ? { mimeType } : {}),
    ...(typeof caption === 'string' && caption ? { caption } : {}),
  };
}

/**
 * The displayable attachments in a message's metadata JSON, normalized to the
 * known fields. Invalid JSON, a missing or empty list and malformed entries
 * yield none; `mediaRefs` and other keys are ignored.
 */
export function parseDisplayMedia(metadata: string | null | undefined): DisplayAttachment[] {
  if (!metadata) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata);
  } catch {
    return [];
  }
  const media = parsed && typeof parsed === 'object' ? (parsed as { media?: unknown }).media : undefined;
  if (!Array.isArray(media)) return [];
  return media.map(toDisplayAttachment).filter((a): a is DisplayAttachment => a !== null);
}

/** The fields of a stored message that decide whether it is a chat bubble. */
export interface DisplayHistoryRow {
  role: string;
  content?: string | null;
  metadata?: string | null;
}

/**
 * Whether a stored message is shown as a chat bubble when history is reloaded.
 *
 * Tool-result rows and blank assistant tool_use envelopes are kept for the
 * model's context but are not bubbles. A blank assistant reply that carries
 * display attachments stays visible. The server's WebSocket history and the
 * browser's session-switch history both use this rule, so the two views agree.
 */
export function isVisibleHistoryRow(row: DisplayHistoryRow): boolean {
  if (row.role === 'tool') return false;
  if (row.role !== 'assistant') return true;
  return (typeof row.content === 'string' && row.content.trim().length > 0) || parseDisplayMedia(row.metadata).length > 0;
}
