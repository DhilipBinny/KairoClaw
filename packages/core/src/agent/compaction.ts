/**
 * Re-export shim — delegates to @agw/agent-core.
 *
 * Wraps compaction functions to accept `db: DatabaseAdapter` and internally
 * construct the MessageStore interface that the extracted package expects.
 */

// ── Direct re-exports ────────────────────────────────────────
export type {
  CompactionCheck,
  CompactionResult,
  CompactionOptions,
  CallLLMFn,
  MessageWriter,
  MessageStore,
  CompactionMemoryStore,
} from '@agw/agent-core';

export { estimateTokens, estimateMessageTokens, COMPACTION_NOOP_REASONS } from '@agw/agent-core';
export type { MessageRow } from '@agw/agent-core';

// ── Wrapped re-exports ───────────────────────────────────────
import type { GatewayConfig } from '@agw/types';
import type { DatabaseAdapter } from '../db/index.js';
import { MessageRepository } from '../db/repositories/message.js';
import { SessionRepository } from '../db/repositories/session.js';
import { loadSessionMemoryState, saveSessionMemoryState, saveSessionMemoryStateUnlocked, withSessionExtraction } from './session-memory.js';
import {
  needsCompaction as _needsCompaction,
  compactSession as _compactSession,
  checkAndCompact as _checkAndCompact,
  assessCompaction as _assessCompaction,
  setCompactionLogger,
  type CallLLMFn,
  type MessageStore,
  type CompactionCheck,
  type CompactionResult,
  type CompactionMemoryStore,
  type CompactionOptions,
  COMPACTION_NOOP_REASONS,
} from '@agw/agent-core';
import { createModuleLogger } from '../observability/logger.js';

// Wire the core logger into the agent-core compaction module
const log = createModuleLogger('llm');
setCompactionLogger(log as any);

/** Adapt a MessageRepository to the MessageStore interface. */
function repoToMessageStore(db: DatabaseAdapter): MessageStore {
  const repo = new MessageRepository(db);
  return {
    listBySession: (sessionId, limit) => repo.listBySession(sessionId, limit),
    listSinceId: (sessionId, sinceId) => repo.listSinceId(sessionId, sinceId),
    create: (msg) => repo.create(msg),
    deleteBySession: (sessionId) => repo.deleteBySession(sessionId),
    updateContent: (id, content) => repo.updateContent(id, content),
  };
}

/**
 * The session's saved extraction state, read fresh and saved through the
 * metadata helper. Lock order: callers hold the extraction guard first, then
 * `withStateLock` takes the metadata lock.
 */
function sessionMemoryStore(db: DatabaseAdapter, sessionId: string): CompactionMemoryStore {
  const sessions = new SessionRepository(db);
  return {
    loadState: async () => {
      const row = await sessions.getById(sessionId);
      return row ? loadSessionMemoryState(row) : null;
    },
    saveState: (state) => saveSessionMemoryState(sessionId, state, sessions),
    withStateLock: (fn) => sessions.withMetadataLock(sessionId, () => fn(
      (state) => saveSessionMemoryStateUnlocked(sessionId, state, sessions),
    )),
  };
}

/** Check whether a session's context is large enough to warrant compaction. */
export async function needsCompaction(
  sessionId: string,
  modelId: string,
  db: DatabaseAdapter,
  config: GatewayConfig,
  options: CompactionOptions = {},
): Promise<CompactionCheck> {
  return _needsCompaction(sessionId, modelId, repoToMessageStore(db), config, options);
}

/** The caller's options, with the session's own extraction state when none is given. */
function withSessionMemory(db: DatabaseAdapter, sessionId: string, options: CompactionOptions): CompactionOptions {
  return { ...options, memory: options.memory ?? sessionMemoryStore(db, sessionId) };
}

/**
 * Perform compaction on a session — summarizes older messages and keeps recent ones.
 * Holds the session's extraction guard for the whole run, so background
 * extraction cannot save a cursor for the ids this rewrite replaces.
 */
export async function compactSession(
  sessionId: string,
  tenantId: string,
  modelId: string,
  db: DatabaseAdapter,
  config: GatewayConfig,
  callLLM?: CallLLMFn,
  scopeKey?: string | null,
  options: CompactionOptions = {},
): Promise<CompactionResult> {
  return withSessionExtraction(sessionId, () => _compactSession(
    sessionId, tenantId, modelId, repoToMessageStore(db), db, config, callLLM, scopeKey, withSessionMemory(db, sessionId, options),
  ));
}

/**
 * Check and compact if needed. Called before agent turns.
 *
 * Two-stage compaction:
 * - Stage 1 (soft, 50% threshold): Strip old tool results in-place, no LLM call
 * - Stage 2 (hard, 75% threshold): Full LLM summarization with structured output
 *
 * `options.overheadTokens` is the measured rest of the request; thresholds
 * apply to what it leaves of the window. The size check runs without any
 * lock, so an ordinary turn never waits for a background extraction. Only
 * when a stage is due does it take the session's extraction guard, where the
 * check is repeated on fresh history.
 */
export async function checkAndCompact(
  sessionId: string,
  modelId: string,
  db: DatabaseAdapter,
  config: GatewayConfig,
  callLLM?: CallLLMFn,
  tenantId?: string,
  scopeKey?: string | null,
  options: CompactionOptions = {},
): Promise<CompactionResult> {
  const messageStore = repoToMessageStore(db);
  const { stage, tokens, threshold, overheadExceedsWindow } = await _assessCompaction(sessionId, modelId, messageStore, config, options);
  if (overheadExceedsWindow) return { compacted: false, tokens, threshold, reason: COMPACTION_NOOP_REASONS.overheadExceedsWindow };
  if (stage === 'none') return { compacted: false, tokens, threshold };
  return withSessionExtraction(sessionId, () => _checkAndCompact(
    sessionId, modelId, messageStore, db, config, callLLM, tenantId, scopeKey, withSessionMemory(db, sessionId, options),
  ));
}

/**
 * Manual `/compact`: the same stages as checkAndCompact, but a due hard
 * compaction always runs. The ordinary pre-turn check skips a history whose
 * summary was recently too large to help; a person asking for compaction
 * gets a fresh attempt.
 */
export async function compactOnRequest(
  sessionId: string,
  modelId: string,
  db: DatabaseAdapter,
  config: GatewayConfig,
  callLLM: CallLLMFn | undefined,
  tenantId: string,
  scopeKey?: string | null,
  signal?: AbortSignal,
): Promise<CompactionResult> {
  const call: CallLLMFn | undefined = callLLM && signal ? (a) => callLLM({ ...a, signal }) : callLLM;
  const { stage } = await _assessCompaction(sessionId, modelId, repoToMessageStore(db), config);
  if (stage === 'hard') return compactSession(sessionId, tenantId, modelId, db, config, call, scopeKey, { signal });
  // History can grow into the hard stage before the guarded re-check; it must still skip the memo.
  return checkAndCompact(sessionId, modelId, db, config, call, tenantId, scopeKey, { manual: true, signal });
}
