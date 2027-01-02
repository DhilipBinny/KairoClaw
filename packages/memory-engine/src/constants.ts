/**
 * Constants owned by @agw/memory-engine.
 */

// ── Session memory: files and triggers ────────────────────
/** Folder (under the scoped memory dir) holding one notes file per session. */
export const SESSION_MEMORY_DIR = 'session-context';

// ── Scope folders ─────────────────────────────────────────
/** A scope's media folder; inbound files stay in it when a legacy scope is migrated. */
export const SCOPE_MEDIA_DIR = 'media';
/** Documents folder of a scope (and of shared/). */
export const SCOPE_DOCUMENTS_DIR = 'documents';
/** Daily notes folder, relative to a scope root. */
export const SCOPE_SESSIONS_DIR = `memory/sessions`;
/** Folders every scope gets, relative to the scope root. */
export const SCOPE_SUBDIRS: readonly string[] = [SCOPE_SESSIONS_DIR, `memory/${SESSION_MEMORY_DIR}`, SCOPE_DOCUMENTS_DIR, SCOPE_MEDIA_DIR];
/** Daily notes file name; such files are merged by appending during scope migration. */
export const DAILY_SESSION_FILE = /^\d{4}-\d{2}-\d{2}\.md$/;
/** Context size at which the first extraction runs. */
export const SESSION_MEMORY_INIT_TOKEN_THRESHOLD = 8_000;
/** Context growth since the last extraction that triggers the next one. */
export const SESSION_MEMORY_GROWTH_TOKEN_THRESHOLD = 4_000;
/** Notes files untouched for longer than this are removed by cleanup. */
export const SESSION_MEMORY_MAX_AGE_DAYS = 7;

// ── Session memory: extraction batches ────────────────────
/** Character budget for the rendered messages sent in one extraction call (separators included). */
export const SESSION_MEMORY_BATCH_MAX_CHARS = 20_000;
/** Most extraction calls one run makes before leaving the rest of the backlog pending. */
export const SESSION_MEMORY_MAX_BATCHES_PER_RUN = 3;
/**
 * Version stamped on state whose cursor is known to match the notes file.
 * State without it (written before cursors tracked only rendered rows) can still
 * feed conversational memory but cannot certify what compaction may remove.
 */
export const SESSION_MEMORY_COVERAGE_VERSION = 2;
/** Joins rendered message lines in an extraction batch. */
export const SESSION_MEMORY_LINE_SEPARATOR = '\n';
/** Appended where rendered text was cut. */
export const SESSION_MEMORY_ELLIPSIS = '...';

// ── Session memory: per-row rendering limits ──────────────
/** Max characters of a tool result shown to the extractor. */
export const SESSION_MEMORY_TOOL_RESULT_MAX_CHARS = 200;
/** Max characters of assistant text shown alongside its tool calls. */
export const SESSION_MEMORY_TOOL_CALL_TEXT_MAX_CHARS = 300;
/** Max characters of a user or plain assistant message shown to the extractor. */
export const SESSION_MEMORY_MESSAGE_MAX_CHARS = 500;
/** Max characters of a tool_call_id shown in a tool result label. */
export const SESSION_MEMORY_TOOL_ID_MAX_CHARS = 100;
/** Max characters of the joined tool names shown for an assistant tool call. */
export const SESSION_MEMORY_TOOL_NAMES_MAX_CHARS = 200;
/** Hard cap on one rendered line, whatever its parts. */
export const SESSION_MEMORY_LINE_MAX_CHARS = 1_200;

// ── Session memory: notes size and validity ───────────────
/** Existing notes shown to the extractor are cut to this length. */
export const SESSION_MEMORY_EXISTING_NOTES_MAX_CHARS = 12_000;
/** Notes written to disk are capped to this length. */
export const SESSION_MEMORY_NOTES_MAX_CHARS = 20_000;
/** Notes used as a compaction summary are limited to this length. */
export const SESSION_MEMORY_COMPACTION_MAX_CHARS = 12_000;
/** Notes shorter than this are treated as empty. */
export const SESSION_MEMORY_MIN_NOTES_CHARS = 50;
/** A notes file needs at least this many section headings to be usable. */
export const SESSION_MEMORY_MIN_FILE_HEADINGS = 2;
/** Extractor output needs at least this many section headings to be accepted. */
export const SESSION_MEMORY_MIN_OUTPUT_HEADINGS = 3;
