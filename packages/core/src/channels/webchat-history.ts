/**
 * Display projection of a stored conversation for web chat history reload.
 *
 * Tool-result rows and empty assistant tool_use envelopes are part of the
 * model's context (persisted for replay/compaction, #184) but are not chat
 * bubbles. An assistant reply that carried only attachments has blank text
 * but display media in `metadata.media` (the shared contract in
 * @agw/types parseDisplayMedia, which the UI renders with), so it stays visible.
 */

import { parseDisplayMedia } from '@agw/types';

export interface HistoryRow {
  role: string;
  content: string | null;
  metadata: string | null;
}

/** Whether a stored message is shown as a chat bubble on history reload. */
export function isVisibleHistoryRow(row: HistoryRow): boolean {
  if (row.role === 'tool') return false;
  if (row.role !== 'assistant') return true;
  return (typeof row.content === 'string' && row.content.trim().length > 0) || parseDisplayMedia(row.metadata).length > 0;
}

/** The newest `limit` visible rows, filtered before the limit is applied. */
export function visibleHistory<T extends HistoryRow>(rows: T[], limit: number): T[] {
  return rows.filter(isVisibleHistoryRow).slice(-limit);
}
