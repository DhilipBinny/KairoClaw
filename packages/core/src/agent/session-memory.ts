/**
 * Re-export shim — delegates to @agw/memory-engine.
 *
 * Wraps extractSessionMemory() and saveSessionMemoryState() to accept
 * the core DatabaseAdapter / SessionRepository and internally construct
 * the MessageLister / SessionUpdater interfaces that the extracted
 * package expects.
 */

// ── Direct re-exports (no adaptation needed) ─────────────
export type { SessionMemoryState } from '@agw/memory-engine';
export {
  SESSION_MEMORY_TEMPLATE,
  getSessionMemoryPath,
  readSessionMemory,
  getSessionMemoryForCompaction,
  loadSessionMemoryState,
  createInitialState,
  shouldExtractSessionMemory,
  cleanupSessionMemoryFiles,
} from '@agw/memory-engine';

// ── Wrapped re-exports ───────────────────────────────────
import type { GatewayConfig, ChatArgs, ProviderResponse } from '@agw/types';
import type { DatabaseAdapter } from '../db/index.js';
import { MessageRepository } from '../db/repositories/message.js';
import { SessionRepository, type SessionRow } from '../db/repositories/session.js';
import {
  extractSessionMemory as _extractSessionMemory,
  saveSessionMemoryState as _saveSessionMemoryState,
  loadSessionMemoryState,
  createInitialState,
  setSessionMemoryLogger,
  clearSessionMemory,
  clearSessionMemoryInAllScopes,
  SESSION_MEMORY_COVERAGE_VERSION,
} from '@agw/memory-engine';
import { forgetIneffective, resetCoverageState } from '@agw/agent-core';
import type { SessionMemoryState, MessageLister, SessionUpdater } from '@agw/memory-engine';
import { createModuleLogger } from '../observability/logger.js';
import { KeyedMutex } from '../queue/keyed-mutex.js';

// Wire the core logger into the memory-engine session-memory module
const log = createModuleLogger('memory');
setSessionMemoryLogger(log as any);

/** Adapt a MessageRepository to the MessageLister interface. */
function repoToMessageLister(db: DatabaseAdapter): MessageLister {
  const repo = new MessageRepository(db);
  return {
    listBySession: (sessionId, limit) => repo.listBySession(sessionId, limit),
    listSinceId: (sessionId, sinceId) => repo.listSinceId(sessionId, sinceId),
  };
}

/** Adapt a SessionRepository to the SessionUpdater interface. */
function repoToSessionUpdater(repo: SessionRepository): SessionUpdater {
  return {
    mutateMetadata: (id, mutate) => repo.mutateMetadata(id, mutate),
  };
}

/**
 * Extract/update session memory from recent messages.
 * Backward-compatible wrapper that accepts `db: DatabaseAdapter`.
 */
export async function extractSessionMemory(opts: {
  sessionId: string;
  scopeKey: string | null;
  db: DatabaseAdapter;
  config: GatewayConfig;
  state: SessionMemoryState;
  currentTokens: number;
  callLLM: (args: ChatArgs) => Promise<ProviderResponse>;
}): Promise<SessionMemoryState> {
  return _extractSessionMemory({
    sessionId: opts.sessionId,
    scopeKey: opts.scopeKey,
    messageLister: repoToMessageLister(opts.db),
    config: opts.config,
    state: opts.state,
    currentTokens: opts.currentTokens,
    callLLM: opts.callLLM,
  });
}

/**
 * Save session memory state to session metadata.
 * Backward-compatible wrapper that accepts a concrete SessionRepository.
 */
export async function saveSessionMemoryState(
  sessionId: string,
  state: SessionMemoryState,
  sessionRepo: SessionRepository,
): Promise<void> {
  await _saveSessionMemoryState(sessionId, state, repoToSessionUpdater(sessionRepo));
  // New notes or coverage may let a summary that was too large now fit.
  forgetIneffective(sessionId);
}

/** `saveSessionMemoryState` for callers already holding the session's metadata lock. */
export async function saveSessionMemoryStateUnlocked(
  sessionId: string,
  state: SessionMemoryState,
  sessionRepo: SessionRepository,
): Promise<void> {
  return _saveSessionMemoryState(sessionId, state, {
    mutateMetadata: (id, mutate) => sessionRepo.mutateMetadataUnlocked(id, mutate),
  });
}

// ── Per-session extraction guard ─────────────────────────
//
// Turn-end extraction, session-end extraction and compaction all move the
// session-memory cursor. Running two of them at once lets the slower one save
// a stale cursor over the newer one, so they share one guard per session.

const extractionGuard = new KeyedMutex();

/** True while an extraction (or a compaction holding the guard) runs for this session. */
export function isSessionExtractionActive(sessionId: string): boolean {
  return extractionGuard.isLocked(sessionId);
}

/**
 * Run `fn` holding the session's extraction guard, after any earlier holder
 * finishes. Do not call again from inside `fn` (it would wait on itself); use
 * `extractAndSaveSessionMemory`, which expects the guard to be held already.
 */
export function withSessionExtraction<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  return extractionGuard.run(sessionId, fn);
}

/**
 * Extract from the session's saved cursor and save the new state.
 * The caller must hold the guard (`withSessionExtraction`). The state is read
 * from the database here, inside the guard, never from a copy taken earlier.
 * Returns the saved state and whether any batch moved the notes forward
 * (false when every batch failed or nothing was new), or null when session
 * memory is disabled or the session no longer exists.
 */
export async function extractAndSaveSessionMemory(opts: {
  sessionId: string;
  scopeKey: string | null;
  db: DatabaseAdapter;
  config: GatewayConfig;
  currentTokens: number;
  callLLM: (args: ChatArgs) => Promise<ProviderResponse>;
}): Promise<{ state: SessionMemoryState; advanced: boolean } | null> {
  if (opts.config.agent?.sessionMemory?.enabled === false) return null;
  const sessionRepo = new SessionRepository(opts.db);
  const session = await sessionRepo.getById(opts.sessionId);
  if (!session) return null;
  const state = loadSessionMemoryState(session) ?? createInitialState();
  const next = await extractSessionMemory({ ...opts, state });
  await saveSessionMemoryState(opts.sessionId, next, sessionRepo);
  // Every successful batch counts one extraction; an unchanged count means no notes were written.
  return { state: next, advanced: next.extractionCount > state.extractionCount };
}

// ── Destructive history edits ────────────────────────────

/**
 * True when the saved state says the notes on disk no longer describe the
 * history: coverage was restarted from zero (after a fallback compaction, a
 * reset or a deleted covered message). Such notes are never injected, even if
 * removing the file failed. Sessions with no saved state (legacy) keep their
 * notes as before.
 */
export function sessionNotesSuperseded(session: Pick<SessionRow, 'metadata'>): boolean {
  const state = loadSessionMemoryState(session as SessionRow);
  return state?.coverageVersion === SESSION_MEMORY_COVERAGE_VERSION && state.lastExtractedMessageId === 0;
}

/**
 * History the notes may describe was removed (/new, /reset, or a deleted
 * covered message): coverage restarts from zero, so neither the prompt nor the
 * next extraction uses the old notes, and the notes file is removed (best
 * effort). Without a known scope the session's notes are removed from every
 * scope. The caller must hold the session's extraction guard.
 */
export async function invalidateSessionNotes(opts: {
  db: DatabaseAdapter;
  workspace: string;
  sessionId: string;
  scopeKey?: string | null;
}): Promise<void> {
  const repo = new SessionRepository(opts.db);
  const row = await repo.getById(opts.sessionId);
  if (!row) return;
  await saveSessionMemoryState(opts.sessionId, resetCoverageState(loadSessionMemoryState(row)), repo);
  try {
    if (opts.scopeKey === undefined) clearSessionMemoryInAllScopes(opts.workspace, opts.sessionId);
    else clearSessionMemory(opts.workspace, opts.scopeKey, opts.sessionId);
  } catch (e) {
    log.warn({ sessionId: opts.sessionId, err: e instanceof Error ? e.message : String(e) }, 'Failed to remove superseded session notes');
  }
}
