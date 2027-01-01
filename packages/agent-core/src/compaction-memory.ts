/**
 * Session-memory coverage for compaction.
 *
 * Compaction may use the session's structured notes as its summary only when
 * the notes are known to describe every message being removed. After the
 * rewrite (which gives every kept row a new id) the extraction cursor is moved
 * onto the new ids so extraction neither skips nor repeats history.
 */

import type { ChatArgs, GatewayConfig, ProviderResponse, AgwLogger } from '@agw/types';
import { noopLogger } from '@agw/types';
import {
  type MessageRow,
  type MessageLister,
  type SessionMemoryState,
  createInitialState,
  extractSessionMemory,
  readUsableSessionMemory,
  isValidSessionMemoryCursor,
  estimateMessageTokens,
  SESSION_MEMORY_COVERAGE_VERSION,
  SESSION_MEMORY_COMPACTION_MAX_CHARS,
} from '@agw/memory-engine';

let log: AgwLogger = noopLogger;

export function setCompactionMemoryLogger(logger: AgwLogger): void {
  log = logger;
}

/** Writes the state while the caller already holds the state's write lock. */
export type LockedStateSaver = (state: SessionMemoryState) => Promise<void>;

/** Access to the session's saved extraction state, supplied by the host. */
export interface CompactionMemoryStore {
  /** Read the saved state fresh from storage (null when none is saved). */
  loadState(): Promise<SessionMemoryState | null>;
  /** Persist the state on its own (catch-up progress outside the rewrite). */
  saveState(state: SessionMemoryState): Promise<void>;
  /**
   * Hold the state's write lock for all of `fn`, which receives a saver that
   * writes without re-taking it. Compaction runs its whole rewrite transaction
   * inside, so no other writer can read the old state before the commit.
   */
  withStateLock<T>(fn: (save: LockedStateSaver) => Promise<T>): Promise<T>;
}

export interface CoverageContext {
  sessionId: string;
  scopeKey: string | null;
  config: GatewayConfig;
  messageLister: MessageLister;
  memory: CompactionMemoryStore;
  callLLM?: (args: ChatArgs) => Promise<ProviderResponse>;
  /** False once this compaction already ran its catch-up: coverage is then only rechecked. */
  allowCatchUp?: boolean;
}

/** The notes and the state that certifies them. */
export interface CoveredNotes {
  notes: string;
  state: SessionMemoryState;
}

/** Highest id among the rows compaction removes (0 when none). */
export function maxMessageId(rows: MessageRow[]): number {
  return rows.reduce((max, r) => (r.id > max ? r.id : max), 0);
}

/**
 * Notes count as covering the removed rows only when the state is a verified
 * cursor, the cursor reaches the last removed row, and the notes are usable
 * and fit the compaction limit whole (a truncated summary would drop facts).
 */
function checkCoverage(ctx: CoverageContext, state: SessionMemoryState | null, maxRemovedId: number): CoveredNotes | null {
  if (!state || state.coverageVersion !== SESSION_MEMORY_COVERAGE_VERSION) return null;
  if (!isValidSessionMemoryCursor(state.lastExtractedMessageId) || state.lastExtractedMessageId < maxRemovedId) return null;
  const notes = readUsableSessionMemory(ctx.config.agent.workspace, ctx.scopeKey, ctx.sessionId);
  if (notes === null || notes.length > SESSION_MEMORY_COMPACTION_MAX_CHARS) return null;
  return { notes, state };
}

/**
 * Return notes that cover every removed row, running one catch-up extraction
 * when the saved notes fall short (unless `ctx.allowCatchUp` is false). The
 * caller must already hold the session's extraction guard. Returns the latest
 * known state either way so the caller can carry its counters forward, and
 * whether a catch-up was attempted.
 */
export async function resolveCoveredNotes(
  ctx: CoverageContext,
  olderMessages: MessageRow[],
  allMessages: MessageRow[],
): Promise<{ covered: CoveredNotes | null; state: SessionMemoryState | null; caughtUp: boolean }> {
  const maxRemovedId = maxMessageId(olderMessages);
  let state: SessionMemoryState | null = null;
  let caughtUp = false;
  try {
    state = await ctx.memory.loadState();
    const covered = checkCoverage(ctx, state, maxRemovedId);
    if (covered || !ctx.callLLM || ctx.allowCatchUp === false || ctx.config.agent?.sessionMemory?.enabled === false) return { covered, state, caughtUp };

    log.info({ sessionId: ctx.sessionId, cursor: state?.lastExtractedMessageId ?? 0, maxRemovedId }, 'Compaction: session notes do not cover removed messages, catching up');
    caughtUp = true;
    state = await extractSessionMemory({
      sessionId: ctx.sessionId,
      scopeKey: ctx.scopeKey,
      messageLister: ctx.messageLister,
      config: ctx.config,
      state: state ?? createInitialState(),
      currentTokens: estimateMessageTokens(allMessages),
      callLLM: ctx.callLLM,
    });
    await ctx.memory.saveState(state);
    return { covered: checkCoverage(ctx, state, maxRemovedId), state, caughtUp };
  } catch (err) {
    log.warn({ sessionId: ctx.sessionId, err: err instanceof Error ? err.message : String(err) }, 'Compaction: session notes unavailable, falling back');
    return { covered: null, state, caughtUp };
  }
}

/**
 * State after a rewrite that used the verified notes as its summary.
 * The cursor moves to the new id of the last kept row in the contiguous run
 * (from the start of the kept rows) whose old ids were all covered; it stops
 * at the first uncovered row, because kept rows are in time order and ids need
 * not be. With no covered kept row, the summary row itself (the notes) is the
 * last covered row.
 */
export function remapCoveredState(
  state: SessionMemoryState,
  summaryId: number,
  retained: MessageRow[],
  newIds: number[],
): SessionMemoryState {
  let cursor = summaryId;
  for (const [i, row] of retained.entries()) {
    if (row.id > state.lastExtractedMessageId) break;
    cursor = newIds[i]!;
  }
  return { ...state, lastExtractedMessageId: cursor, coverageVersion: SESSION_MEMORY_COVERAGE_VERSION };
}

/**
 * State after a rewrite whose summary did not come from the notes (LLM summary
 * or truncation). The old notes no longer describe what the session holds, so
 * extraction restarts from the first row — the new summary.
 */
export function resetCoverageState(previous: SessionMemoryState | null): SessionMemoryState {
  return {
    lastExtractedMessageId: 0,
    tokensAtLastExtraction: 0,
    extractionCount: previous?.extractionCount ?? 0,
    coverageVersion: SESSION_MEMORY_COVERAGE_VERSION,
  };
}
