/**
 * Where hard compaction may cut a session's history, whether a cut can save
 * enough to be worth a rewrite, and a short memory of cuts whose summary
 * turned out too large to help.
 */
import { estimateMessageTokens, type MessageRow } from '@agw/memory-engine';
import { classifyHistoryRow } from './history-rows.js';

/** A hard compaction must shrink the history by at least this share of its tokens. */
const MIN_COMPACTION_SAVINGS_RATIO = 0.1;
/** Sessions whose ineffective prefix is remembered at once; the oldest is dropped beyond this. */
const INEFFECTIVE_PREFIX_MEMO_MAX = 500;
/** How long a prefix whose summary was too large is skipped by pre-turn compaction. */
const INEFFECTIVE_PREFIX_TTL_MS = 30 * 60 * 1000;

// ─── API-round safe boundary ────────────────────────────────

/**
 * Find a safe cut index that doesn't split tool_use/tool_result pairs.
 *
 * Given a desired cut index, adjusts it backward to ensure:
 * - No orphaned tool_use without its tool_result(s)
 * - No orphaned tool_result without its tool_use
 *
 * An API round = [assistant (with tool_use)] + [tool_result(s)].
 * The cut must fall at a boundary between complete rounds.
 */
export function findSafeCompactionBoundary(messages: MessageRow[], desiredCutIndex: number): number {
  let cutIndex = desiredCutIndex;

  // Don't cut past the end
  if (cutIndex >= messages.length) return messages.length;
  if (cutIndex <= 0) return 0;

  // Walk backward from the cut point to find a safe boundary.
  // A safe boundary is where the message BEFORE the cut is NOT:
  // - an assistant message with tool_calls (would orphan the tool_use)
  // - a tool message (would orphan the tool_result from its tool_use)
  while (cutIndex > 0) {
    const msgAtCut = messages[cutIndex];
    const msgBeforeCut = messages[cutIndex - 1];

    // If the message at the cut point is a tool result, we'd be splitting
    // it from its assistant tool_use. Move the cut earlier.
    if (msgAtCut.role === 'tool') {
      cutIndex--;
      continue;
    }

    // If the message before the cut is an assistant with tool_calls,
    // the tool results are on the "keep" side but the tool_use is on the
    // "compact" side — orphaned. Move the cut earlier to include both.
    if (msgBeforeCut.role === 'assistant' && msgBeforeCut.tool_calls) {
      cutIndex--;
      continue;
    }

    // Safe boundary found
    break;
  }

  return cutIndex;
}

// ─── Retention candidates ───────────────────────────────────

/** Index of the latest message a person sent, or messages.length when there is none. */
function latestUserTurnStart(messages: MessageRow[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (classifyHistoryRow(messages[i]!) === 'user-turn') return i;
  }
  return messages.length;
}

/** Smallest token saving that makes rewriting the history worthwhile. */
export function minCompactionSavings(oldTokens: number): number {
  return Math.ceil(oldTokens * MIN_COMPACTION_SAVINGS_RATIO);
}

/**
 * Cut indexes hard compaction may use, smallest first: rows before a cut are
 * summarised, rows from it on are kept verbatim. The latest user turn (its
 * request and every tool round after it) is never cut. The first candidate
 * honours keepRecentMessages; the second relaxes it all the way to that
 * protected turn. Each is moved back to a tool-round boundary. Only cuts whose
 * removed rows could save the minimum are returned, so a tiny preferred prefix
 * never hides a large completed turn behind it. Empty when nothing qualifies.
 */
export function retentionCandidates(messages: MessageRow[], keepRecentMessages: number, oldTokens: number): number[] {
  const protectedStart = latestUserTurnStart(messages);
  const preferred = messages.length - Math.min(Math.max(keepRecentMessages, 0), messages.length);
  const cuts = [
    findSafeCompactionBoundary(messages, Math.min(preferred, protectedStart)),
    findSafeCompactionBoundary(messages, protectedStart),
  ];
  const minSavings = minCompactionSavings(oldTokens);
  return [...new Set(cuts)].filter(cut => cut > 0 && estimateMessageTokens(messages.slice(0, cut)) > minSavings);
}

/** Whether any cut exists at all, ignoring savings (distinguishes the two no-op reasons). */
export function hasSafeCut(messages: MessageRow[]): boolean {
  return findSafeCompactionBoundary(messages, latestUserTurnStart(messages)) > 0;
}

// ─── Ineffective prefix memo ────────────────────────────────

const ineffectivePrefixes = new Map<string, { prefixKey: string; expiresAt: number }>();

/**
 * Identifies the history a summary attempt saw: the last row ids of the
 * preferred (smallest) and largest candidate cuts, which move with any new
 * turn or rewrite, and the history's token estimate, which also changes when
 * old tool results are cleared in place.
 */
export function prefixKeyOf(messages: MessageRow[], cuts: number[], historyTokens: number): string {
  const lastIdBefore = (cut: number | undefined) => (cut === undefined ? 0 : messages[cut - 1]?.id ?? 0);
  return `${lastIdBefore(cuts[0])}:${lastIdBefore(cuts[cuts.length - 1])}:${historyTokens}`;
}

/** Whether a pre-turn attempt on this exact prefix recently produced a summary too large to help. */
export function isKnownIneffective(sessionId: string, prefixKey: string, now = Date.now()): boolean {
  const entry = ineffectivePrefixes.get(sessionId);
  if (!entry) return false;
  if (entry.expiresAt <= now) {
    ineffectivePrefixes.delete(sessionId);
    return false;
  }
  return entry.prefixKey === prefixKey;
}

/** Remember that summarising this prefix did not save enough. Bounded; oldest entries go first. */
export function rememberIneffective(sessionId: string, prefixKey: string, now = Date.now()): void {
  ineffectivePrefixes.delete(sessionId);
  ineffectivePrefixes.set(sessionId, { prefixKey, expiresAt: now + INEFFECTIVE_PREFIX_TTL_MS });
  if (ineffectivePrefixes.size > INEFFECTIVE_PREFIX_MEMO_MAX) {
    const oldest = ineffectivePrefixes.keys().next().value;
    if (oldest !== undefined) ineffectivePrefixes.delete(oldest);
  }
}

/** Forget a session's entry once its history was rewritten or its session notes changed. */
export function forgetIneffective(sessionId: string): void {
  ineffectivePrefixes.delete(sessionId);
}
