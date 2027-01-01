// ── Interfaces ────────────────────────────────────────────
export type {
  MessageRow,
  MessageLister,
  SessionUpdater,
  SessionRow,
} from './interfaces.js';

// ── Token estimation ──────────────────────────────────────
export { estimateTokens, estimateMessageTokens, setTokenEstimatorLogger } from './token-estimator.js';

// ── Memory system (chunk indexing + search) ───────────────
export { MemorySystem } from './memory-system.js';
export type { MemoryChunk, MemoryStats } from './memory-system.js';

// ── Session memory ────────────────────────────────────────
export {
  getSessionMemoryPath,
  readSessionMemory,
  getSessionMemoryForCompaction,
  readUsableSessionMemory,
  clearSessionMemory,
  clearSessionMemoryInAllScopes,
  isValidSessionMemoryCursor,
  formatMessagesForExtraction,
  loadSessionMemoryState,
  saveSessionMemoryState,
  createInitialState,
  shouldExtractSessionMemory,
  extractSessionMemory,
  cleanupSessionMemoryFiles,
  setSessionMemoryLogger,
  SESSION_MEMORY_TEMPLATE,
} from './session-memory.js';
export type { SessionMemoryState, ExtractionBatch, ExtractSessionMemoryOptions } from './session-memory.js';
export {
  SESSION_MEMORY_BATCH_MAX_CHARS,
  SESSION_MEMORY_MAX_BATCHES_PER_RUN,
  SESSION_MEMORY_COVERAGE_VERSION,
  SESSION_MEMORY_COMPACTION_MAX_CHARS,
} from './constants.js';
export { formatDailyEntry, newestEntriesWithin } from './daily-notes.js';

// ── Auto-memory (profile extraction + consolidation) ──────
export {
  autoSummarizeToMemory,
  maybeExtractToProfile,
  consolidateMemory,
  setAutoMemoryLogger,
} from './auto-memory.js';

// ── Scope (per-user memory isolation) ─────────────────────
export {
  deriveScopeKey,
  deriveGroupScopeKey,
  isGroupScopeKey,
  isSafeScopeKey,
  resolveScopedFile,
  getScopedMemoryDir,
  ensureScopeDir,
  migrateScopesToUserUUID,
  migrateToSharedDir,
} from './scope.js';

// ── Symlink-safe workspace folders ────────────────────────
export { resolvePlainDir, resolvePlainDirSync, plainDirExistsSync } from './plain-dirs.js';
