/**
 * Daily session-note files (`memory/sessions/YYYY-MM-DD.md`).
 *
 * Entries are appended in time order, so the newest facts sit at the END of the
 * file. Anything that injects a budgeted slice must keep the newest entries,
 * not the first characters.
 */

/** Entry header written by {@link formatDailyEntry}: `## HH:MM:SS (channel)`. */
const ENTRY_HEADER_RE = /^## \d{2}:\d{2}:\d{2} \([^\r\n]+\)\r?$/gm;
const TRUNCATION_MARKER = '…';
const ENTRY_SEPARATOR = '\n';

/** Format one appended entry. `timestamp` is `HH:MM:SS` (UTC). */
export function formatDailyEntry(timestamp: string, channel: string, summary: string): string {
  return `\n## ${timestamp} (${channel})\n${summary}\n`;
}

interface SplitNotes {
  preamble: string;
  entries: string[];
}

function splitEntries(content: string): SplitNotes {
  const starts = [...content.matchAll(ENTRY_HEADER_RE)].map(m => m.index!);
  if (starts.length === 0) return { preamble: content, entries: [] };
  const entries = starts.map((start, i) => content.slice(start, starts[i + 1] ?? content.length).trimEnd());
  return { preamble: content.slice(0, starts[0]).trim(), entries };
}

/** Keep an oversized entry's header and the newest end of its body. */
function trimEntry(entry: string, maxChars: number): string {
  const newline = entry.indexOf('\n');
  const header = newline === -1 ? entry : entry.slice(0, newline);
  const prefix = `${header}\n${TRUNCATION_MARKER}`;
  if (prefix.length > maxChars) return entry.slice(entry.length - maxChars);
  return prefix + entry.slice(entry.length - (maxChars - prefix.length));
}

/**
 * The newest complete entries that fit in `maxChars`, in chronological order.
 *
 * - A file already within budget is returned unchanged.
 * - Entries are a contiguous suffix; separators count against the budget.
 * - If even the newest entry is too long, its header is kept with the end of
 *   its body behind a `…` marker.
 * - Text before the first entry is kept only if room remains.
 * - A file without entry headers keeps its most recent characters.
 *
 * O(n) in the file length. The result never exceeds `maxChars`.
 */
export function newestEntriesWithin(content: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (content.length <= maxChars) return content;

  const { preamble, entries } = splitEntries(content);
  if (entries.length === 0) return content.slice(content.length - maxChars);

  const newestFirst: string[] = [];
  let used = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const cost = entries[i]!.length + (newestFirst.length > 0 ? ENTRY_SEPARATOR.length : 0);
    if (used + cost > maxChars) break;
    newestFirst.push(entries[i]!);
    used += cost;
  }
  if (newestFirst.length === 0) return trimEntry(entries[entries.length - 1]!, maxChars);
  const kept = newestFirst.reverse();

  const body = kept.join(ENTRY_SEPARATOR);
  const withPreamble = preamble ? `${preamble}${ENTRY_SEPARATOR}${body}` : body;
  return kept.length === entries.length && withPreamble.length <= maxChars ? withPreamble : body;
}
