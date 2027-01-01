/**
 * Classifies stored history rows: which are messages a person sent, which
 * are synthetic rows compaction writes (the context summary and the
 * file-restoration note), and which are everything else.
 *
 * Synthetic rows are recognised by the metadata compaction stores on them,
 * never by their text alone, so a user who types "[Context Summary" is still
 * treated as a user.
 */

/** The fields of a stored message row this module reads. */
export interface ClassifiableRow {
  role: string;
  content: string | null;
  metadata?: string | null;
}

export type HistoryRowClass = 'user-turn' | 'context-summary' | 'file-restoration' | 'other';

/** Text every context summary row starts with. */
export const CONTEXT_SUMMARY_PREFIX = '[Context Summary';
/** metadata.type of the note compaction adds with re-read files. */
export const FILE_RESTORATION_TYPE = 'file-restoration';

function parseMetadata(metadata: string | null | undefined): Record<string, unknown> | null {
  if (!metadata) return null;
  try {
    const parsed: unknown = JSON.parse(metadata);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * How a stored row relates to the conversation. Summary rows carry
 * `metadata.compacted`; the text prefix is only trusted for rows with no
 * metadata at all (summaries have always been written with the marker, while
 * every inbound message stores its channel metadata).
 */
export function classifyHistoryRow(row: ClassifiableRow): HistoryRowClass {
  if (row.role !== 'user') return 'other';
  const meta = parseMetadata(row.metadata);
  if (meta?.compacted === true) return 'context-summary';
  if (meta?.type === FILE_RESTORATION_TYPE) return 'file-restoration';
  if (meta === null && typeof row.content === 'string' && row.content.startsWith(CONTEXT_SUMMARY_PREFIX)) return 'context-summary';
  return 'user-turn';
}

/** Whether the rows contain a compaction summary. */
export function hasContextSummary(rows: readonly ClassifiableRow[]): boolean {
  return rows.some(r => classifyHistoryRow(r) === 'context-summary');
}
