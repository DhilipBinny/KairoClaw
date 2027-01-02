/**
 * Display projection of a stored conversation for web chat history reload.
 * Which rows are chat bubbles is the shared rule in @agw/types
 * (isVisibleHistoryRow), also used by the browser on session switch.
 */

import { isVisibleHistoryRow, type DisplayHistoryRow } from '@agw/types';

/** The newest `limit` visible rows, filtered before the limit is applied. */
export function visibleHistory<T extends DisplayHistoryRow>(rows: T[], limit: number): T[] {
  return rows.filter(isVisibleHistoryRow).slice(-limit);
}
