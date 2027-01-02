// ── Compaction ────────────────────────────────────────────
export {
  estimateTokens,
  estimateMessageTokens,
  needsCompaction,
  compactSession,
  checkAndCompact,
  assessCompaction,
  setCompactionLogger,
  COMPACTION_NOOP_REASONS,
} from './compaction.js';
export type {
  MessageRow,
  MessageWriter,
  MessageStore,
  CompactionCheck,
  CompactionResult,
  CompactionOptions,
  CallLLMFn,
  CompactionMemoryStore,
  CompactionAssessment,
} from './compaction.js';
export { resetCoverageState } from './compaction-memory.js';
export { forgetIneffective } from './compaction-retention.js';
export {
  classifyHistoryRow, hasContextSummary, CONTEXT_SUMMARY_PREFIX, FILE_RESTORATION_TYPE,
  type ClassifiableRow, type HistoryRowClass,
} from './history-rows.js';

// ── System Prompt ────────────────────────────────────────
export { buildSystemPrompt, setPromptLogger, PREVIOUS_SESSION_TAG } from './prompt.js';

// ── Router ───────────────────────────────────────────────
export {
  classifyByRules,
  classifyByLLM,
  stripModelOverride,
  hasModelOverridePrefix,
  routeModel,
  setRouterLogger,
} from './router.js';
export type { RoutingTier, RoutingResult } from './router.js';

// ── Model Selection ──────────────────────────────────────
export {
  selectableModels,
  forcedModel,
  readModelOverride,
  isModelOverrideConfirmed,
  storeModelChoice,
  clearModelChoice,
  isModelUsable,
  isProviderConfigured,
  selectModel,
  baseModel,
  modelChoiceMode,
  roleMayChooseModel,
} from './model-selection.js';
export { runModelCommand, describeSelection, type ModelCommandContext, type ModelCommandResult } from './model-command.js';
export type { ModelSelection, PinRule, ProviderAvailability } from './model-selection.js';

// ── Slash Commands ───────────────────────────────────────
export { handleSlashCommand, isStopCommand } from './slash-commands.js';
export type {
  DailyImageCount,
  SessionListEntry,
  SessionLister,
  SlashCommandContext,
  SlashCommandResult,
} from './slash-commands.js';

// ── Agent Loop Types ────────────────────────────────────────
export type {
  AgentSessionRow,
  AgentContext,
  AgentRoundCallbacks,
} from './loop-types.js';

// ── Message Utilities ───────────────────────────────────────
export {
  buildUserContent,
  normalizeMessages,
  renderToolResultForLLM,
  sanitizeMessagesForLog,
  rowToMessage,
  setMessagesLogger,
} from './messages.js';

// ── Injectable Store Interfaces ─────────────────────────────
export type {
  AgentMessageStore,
  AgentSessionUpdater,
  AgentUsageRecorder,
  AgentToolCallRecorder,
} from './stores.js';
export { COMPACTION_STOPPED_TEXT, NOTHING_TO_STOP_TEXT, SESSION_MODEL_CONFIRMED_KEY, SESSION_MODEL_OVERRIDE_KEY, STOP_REQUESTED_TEXT } from './constants.js';
export { DEFAULT_MODEL_CHOICE, MODEL_CHOICE_MANAGED_TEXT, MODEL_CHOICE_MODES } from './constants.js';
