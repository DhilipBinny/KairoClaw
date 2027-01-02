/**
 * Stored messages → chat bubbles, for history loaded over the WebSocket
 * (`chat.history.result`) and over REST when switching sessions. Attachments
 * come from the shared display contract (parseDisplayMedia in @agw/types),
 * the same rule the server uses to keep attachment-only replies visible.
 * Tool-result rows and blank tool_use envelopes are dropped by the shared
 * isVisibleHistoryRow rule, since the REST session route returns every row.
 */
import { isVisibleHistoryRow, parseDisplayMedia } from '@agw/types';
import type { ChatMessage } from './stores/chat.svelte';
import { HISTORY_TIMESTAMP_STEP_MS } from './constants';

export interface StoredMessage {
  id?: number;
  role: string;
  content?: string | null;
  metadata?: string | null;
}

export function toHistoryMessages(
  rows: StoredMessage[],
  nextId: () => string,
  opts: { sessionId?: string; now?: number } = {},
): ChatMessage[] {
  const now = opts.now ?? Date.now();
  const visible = rows.filter(isVisibleHistoryRow);
  return visible.map((m, i) => {
    const media = parseDisplayMedia(m.metadata);
    return {
      id: nextId(),
      ...(m.id !== undefined ? { dbId: m.id } : {}),
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      role: m.role as ChatMessage['role'],
      content: m.content || '',
      timestamp: now - (visible.length - i) * HISTORY_TIMESTAMP_STEP_MS,
      ...(media.length > 0 ? { media } : {}),
    };
  });
}
