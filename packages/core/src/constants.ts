/**
 * Core package constants — values used within @agw/core only.
 *
 * Other packages (agent-core, tools-common, memory-engine, cron, plugins)
 * own their own constants. Do NOT re-export values here that are consumed
 * by other packages — that creates dead exports and drift risk.
 */

// ── Agent Loop ──────────────────────────────────────────────

export const MAX_TOOL_RESULT_CHARS = 10_000;
export const MAX_TOTAL_TOOL_RESULTS = 30_000;

// ── Agent Loop Guards ────────────────────────────────────────

export const TOOL_LOOP_THRESHOLD = 3;

// ── Workspace ──────────────────────────────────────────────

export const WORKSPACE_MAX_FILE_SIZE = 1_000_000; // 1 MB

// ── Scoped Memory ───────────────────────────────────────────

export const SCOPE_DIR_NAME = 'scopes';
export const SHARED_DIR = 'shared';

// ── Pending Senders ─────────────────────────────────────────

export const PENDING_SEEN_CAP = 5;
export const PENDING_PENDING_CAP = 20;

// ── Media ────────────────────────────────────────────────────

export const MEDIA_RETENTION_DAYS = 7;
export const MEDIA_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const DAILY_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const SQLITE_BACKUP_RETENTION = 7;
export const SQLITE_BACKUP_STARTUP_DELAY_MS = 30_000;
/**
 * Lifetime of a signed media URL. Matched to the retention window so a signed
 * link stays valid for as long as the file exists but no longer.
 */
export const MEDIA_URL_TTL_MS = MEDIA_RETENTION_DAYS * 24 * 60 * 60 * 1000;

// ── Anthropic API ───────────────────────────────────────────

export const ANTHROPIC_API_VERSION = '2023-06-01';

// ── Sub-Agents ──────────────────────────────────────────────

export const SUBAGENT_TIMEOUT_MS = 5 * 60 * 1000;
export const MAX_IN_TURN_SUBAGENTS = 10;

// ── Rate Limiting ───────────────────────────────────────────

export const RATE_LIMIT_MAX = 300;
export const LOGIN_MAP_MAX_SIZE = 10_000;

// Failed API-key authentications allowed per client IP per window before further
// attempts are rejected. Applies to the Bearer/?token= auth path (not just the
// login route), so key-guessing can't bypass the login limiter via other routes.
export const AUTH_FAIL_RATE_LIMIT = 20;
export const AUTH_FAIL_RATE_WINDOW_MS = 60_000;

// ── First-run setup ─────────────────────────────────────────

/** How long a boot-issued setup token stays redeemable. A restart issues a new one. */
export const SETUP_TOKEN_TTL_MS = 15 * 60_000;
/** Random bytes in a setup token (encoded base64url after the prefix). */
export const SETUP_TOKEN_BYTES = 32;
export const SETUP_TOKEN_PREFIX = 'agw_setup_';
/** Public endpoint that redeems the setup token and creates the first admin. */
export const SETUP_ROUTE = '/api/v1/auth/setup';
/** Upper bound on the setup request body; the real payload is well under 1 KB. */
export const SETUP_BODY_LIMIT_BYTES = 4_096;
export const SETUP_TOKEN_MAX_LENGTH = 256;
export const SETUP_ADMIN_NAME_MAX_LENGTH = 100;
/** Permanent API keys: prefix plus 32 random bytes as lowercase hex. */
export const API_KEY_PREFIX = 'agw_sk_';
export const API_KEY_BYTES = 32;
export const API_KEY_FORMAT = /^agw_sk_[0-9a-f]{64}$/;

// ── Alerts ─────────────────────────────────────────────────

export const ALERT_GROUP_WAIT_MS = 30_000;
export const ALERT_COOLDOWN_CRITICAL_MS = 60 * 60 * 1000;
export const ALERT_COOLDOWN_WARNING_MS = 6 * 60 * 60 * 1000;
export const ALERT_REPEAT_CRITICAL_MS = 4 * 60 * 60 * 1000;
export const ALERT_REPEAT_WARNING_MS = 24 * 60 * 60 * 1000;
export const ALERT_RESOLUTION_DELAY_MS = 5 * 60 * 1000;
export const ALERT_FAILURE_THRESHOLD = 2;
export const ALERT_RECOVERY_THRESHOLD = 3;
export const ALERT_HEALTH_PROBE_INTERVAL_MS = 60_000;
export const ALERT_PROVIDER_PROBE_INTERVAL_MS = 5 * 60 * 1000;
export const ALERT_HISTORY_RETENTION_DAYS = 30;
export const ALERT_MAX_INSTANCES = 200;
export const ALERT_WEBHOOK_TIMEOUT_MS = 10_000;
export const ALERT_WEBHOOK_MAX_RETRIES = 3;

// ── WhatsApp ─────────────────────────────────────────────
/** Upper bound for fetching the live WA Web client revision before falling back to the library default. */
export const WHATSAPP_VERSION_FETCH_TIMEOUT_MS = 10_000;

// ── Image generation (image_generate tool) ─────────────────
export const IMAGE_GEN_DEFAULTS = {
  defaultQuality: 'medium',
  maxQuality: 'high',
  monthlyCapUsd: 20,
  maxMonthlyCapUsd: 10_000,
  perUserDailyLimit: 25,
  maxPerUserDailyLimit: 1_000,
} as const;
/** usage_records.provider for image calls is `<provider>:image`, keeping them apart from chat usage. */
export const IMAGE_USAGE_PROVIDER_SUFFIX = ':image';
/** Image generations allowed to run at once in this process; large inputs and responses are held in memory. */
export const IMAGE_GEN_MAX_CONCURRENT = 3;
/** Total bytes of input images (references plus mask) one call may send. */
export const IMAGE_GEN_MAX_TOTAL_INPUT_BYTES = 50_000_000;
/** Name of the agent tool; also the tool-permission pattern seeded as power_user. */
export const IMAGE_GEN_TOOL_NAME = 'image_generate';
/** Most input images (references plus the image being edited) one call may send. */
export const IMAGE_GEN_MAX_INPUT_IMAGES = 10;
/** Headroom over the provider request timeout, so the tool timeout never fires while a paid call is still running. */
export const IMAGE_GEN_TOOL_TIMEOUT_MARGIN_MS = 30_000;

/** Folder inside a scope (or shared/) that holds uploaded and generated images. */
export const MEDIA_DIR_NAME = 'media';
/** File extension for each accepted chat image type; other uploads are saved as JPEG. */
export const CHAT_IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
};
export const DEFAULT_CHAT_IMAGE_MIME = 'image/jpeg';
/** Extension (with its dot) an inbound channel file may keep in its server-generated name. */
export const INBOUND_MEDIA_EXTENSION = /^\.[a-z0-9]{1,10}$/;
/** Extension for an inbound file whose own extension is missing or unsafe. */
export const INBOUND_MEDIA_FALLBACK_EXTENSION = '.bin';
/** Saved inbound files are readable by the server user only. */
export const INBOUND_MEDIA_FILE_MODE = 0o600;
/** Workspace-relative paths shown to the agent in file previews are limited to these characters (scope keys use `:` and `@`). */
export const PREVIEW_SAFE_REL_PATH = /^[\w\-./:@]+$/;
/** File extensions of a Telegram document that is read as an image. */
export const TELEGRAM_IMAGE_DOCUMENT_EXTENSIONS: readonly string[] = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];
/** Reply when a turn's saved file belongs to a scope the conversation no longer resolves to. */
export const ATTACHMENT_SCOPE_CHANGED_REPLY = 'Your file could not be processed because your account link changed. Please send it again.';
/** Most earlier images the agent is reminded of (with their saved paths) when history is loaded. */
export const HISTORY_MEDIA_NOTES_MAX = 10;
/** Most images from the previous turn shown to the model again on the next message. */
export const REPLAY_IMAGES_MAX = 2;
/** Largest image shown again; about 5 MB once base64-encoded, within every provider's per-image limit. */
export const REPLAY_IMAGE_MAX_BYTES = 3_750_000;
/** Longest side, in pixels, of an image shown again (the providers' hard limit is 8000). */
export const REPLAY_IMAGE_MAX_DIMENSION = 8_000;
/**
 * Tokens one attached image is assumed to cost when budgeting a request for
 * compaction. Roughly a 1.15-megapixel image on Anthropic's width*height/750
 * scale; providers resize larger images down to about this.
 */
export const IMAGE_TOKEN_ESTIMATE = 1_600;
/** Longest quoted-message text passed to the agent when a user replies to a message. */
export const REPLY_QUOTE_MAX_CHARS = 1_000;
/** Longest quoted-message sender name passed to the agent. */
export const REPLY_SENDER_MAX_CHARS = 64;
/** Largest image fetched from a quoted message. */
export const REPLY_IMAGE_MAX_BYTES = 10_000_000;
/** Longest wait for a quoted message's image to download before it is left out. */
export const REPLY_IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;
/** The user part of a WhatsApp phone or LID JID: digits only. */
export const WHATSAPP_JID_USER_PATTERN = /^\d{1,32}$/;

/** Built-in provider ids; an OpenAI-compatible endpoint may not use one as its id. */
export const RESERVED_PROVIDER_IDS: readonly string[] = ['anthropic', 'openai', 'ollama', 'kairo-premium', 'gemini', 'compatible'];
/** OpenAI-compatible endpoint id: lowercase slug, used as the model-reference prefix. */
export const COMPATIBLE_ENDPOINT_ID_PATTERN = /^[a-z][a-z0-9-]{1,23}$/;
export const COMPATIBLE_ENDPOINT_NAME_MAX = 40;
export const COMPATIBLE_ENDPOINTS_MAX = 10;
/** Longest model reference accepted in config. */
export const MODEL_REF_MAX_LENGTH = 100;
/** Most models kept from one OpenAI-compatible endpoint's list. */
export const COMPATIBLE_MODELS_MAX = 2_000;
/** Timeout for an OpenAI-compatible endpoint's model list or test request. */
export const COMPATIBLE_REQUEST_TIMEOUT_MS = 10_000;
/** Timeout for each Gemini models.list page (key checks, model refresh, diagnostics). */
export const GEMINI_REQUEST_TIMEOUT_MS = 10_000;

/** Chat id prefix of sub-agent sessions (they run in memory; old versions persisted them). */
export const SUBAGENT_CHAT_PREFIX = 'subagent:';

/** Chat id prefix of cron job sessions (`cron:<jobId>`). */
export const CRON_CHAT_PREFIX = 'cron:';

/** Usage record outcomes: completed, cut short with partial usage, or possibly billed after a failure. */
export const USAGE_OUTCOMES = ['success', 'partial', 'uncertain'] as const;
export type UsageOutcome = typeof USAGE_OUTCOMES[number];
/** Providers whose models run locally and cost nothing per token. */
export const FREE_USAGE_PROVIDERS: readonly string[] = ['ollama'];

/** Allowed range and default for the Usage page reporting window, in days. */
export const USAGE_DAYS_DEFAULT = 30;
export const USAGE_DAYS_MAX = 366;

/** Session list page size: default and upper bound for the `limit` query value. */
export const SESSION_LIST_DEFAULT = 50;
export const SESSION_LIST_MAX = 200;
/** Most sessions the `/sessions` chat command lists. */
export const SESSION_COMMAND_LIST_MAX = 20;
/** Session title length in the dashboard and web chat sidebar. */
export const SESSION_TITLE_MAX_CHARS = 80;
/** Session title length in a `/sessions` chat reply, kept short for phone screens. */
export const SESSION_COMMAND_TITLE_MAX_CHARS = 50;
/** Channels of sub-agent and scheduled sessions, never shown in a session list. */
export const HIDDEN_SESSION_CHANNELS: readonly string[] = ['internal', 'cron'];
/** Channels where a person chats directly; only these can carry a private session-list caller. */
export const INTERACTIVE_CHANNELS: readonly string[] = ['web', 'api', 'telegram', 'whatsapp'];
/**
 * Channels whose inbound user id is a trusted account id (set by auth or by
 * the scheduler). Any other channel's sender id is matched only via sender links.
 */
export const ACCOUNT_ID_CHANNELS: readonly string[] = ['web', 'api', 'internal', 'cron', 'heartbeat'];

/** Random bytes in an uploaded file name so two uploads never collide. */
export const UPLOAD_NAME_RANDOM_BYTES = 6;

/** How long a session's last routed tier is remembered for short continuations ("yes", "go ahead"). */
export const ROUTING_TIER_MEMORY_TTL_MS = 30 * 60_000;
/** Upper bound on sessions whose last routed tier is remembered (oldest dropped first). */
export const ROUTING_TIER_MEMORY_MAX = 1_000;

/** Most files one web chat message may attach. */
export const WEBCHAT_ATTACHMENTS_MAX = 10;
/** Most images one web chat message sends to the model (inline images included). */
export const WEBCHAT_IMAGES_MAX = 5;
/** Raw bytes of all images one web chat message sends to the model (inline images included). */
export const WEBCHAT_IMAGE_BYTES_TOTAL_MAX = 15_000_000;
/** Largest file a user may upload for web chat, and the most read back for a preview. */
export const WEBCHAT_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
/** What the model is asked when a web chat message carries files but no text. */
export const WEBCHAT_FILE_ONLY_PROMPT = 'Please analyze the attached file(s).';
/** Refusal when some files of a web chat message can't be used (each is named in `rejected`). */
export const WEBCHAT_FILES_REJECTED_MESSAGE = 'Some attached files could not be used. Remove or replace them and send again.';
/** Sent when a web chat socket is asked to switch to another account. */
export const WEBCHAT_ACCOUNT_CHANGED_MESSAGE = 'Account changed. Reconnect to switch accounts.';
/** Sent when a signed-in web chat account was deactivated or removed. */
export const WEBCHAT_ACCOUNT_INVALID_MESSAGE = 'Account no longer active';
/** Reason a queued web chat turn is skipped because its connection is gone. */
export const WEBCHAT_CONNECTION_CLOSED_MESSAGE = 'Connection closed before the message could run';
/** Sent when an account check could not complete; the connection is closed rather than trusted. */
export const WEBCHAT_TEMPORARY_FAILURE_MESSAGE = 'Temporarily unavailable. Please reconnect.';
/** WebSocket close code for a refused or no longer valid account (RFC 6455 policy violation). */
export const WS_CLOSE_POLICY_VIOLATION = 1008;
/** WebSocket close code when the server cannot safely continue a connection (RFC 6455 internal error). */
export const WS_CLOSE_INTERNAL_ERROR = 1011;
/** Reply to a web chat selection whose session key is malformed. */
export const WEB_SELECTION_INVALID_KEY_MESSAGE = 'Invalid session key';
/** Reply to a web chat selection of a session that is missing or not readable by the caller. */
export const WEB_SELECTION_NOT_FOUND_MESSAGE = 'Chat not found';
/** Reply to a message sent while a read-only chat is open. */
export const WEB_SELECTION_READ_ONLY_MESSAGE = 'This chat is read-only. Start a new chat to continue.';
/** Reply to a message for a different chat than the one the connection selected. */
export const WEB_SELECTION_MISMATCH_MESSAGE = 'This message is for a different chat than the one open. Reopen the chat and try again.';
/** Separator between file previews, notices and the user's text in one web chat turn. */
export const WEBCHAT_NOTE_SEPARATOR = '\n\n';
/** Reply to a web chat turn whose text or attachment previews match a blocking injection pattern. */
export const WEBCHAT_INPUT_REJECTED = 'Message rejected: suspicious input pattern detected';
/** Shape of the client's correlation id for one web chat send, echoed on its ack and pre-run refusals. */
export const WEBCHAT_CLIENT_MSG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Longest handoff from an automatically expired session shown in the next session's first prompt. */
export const SESSION_HANDOFF_MAX_CHARS = 4_000;
/** Most recent user/assistant exchanges of the expired session included in the handoff. */
export const SESSION_HANDOFF_MAX_EXCHANGES = 3;
/** Newest message rows of the expired session read to find those exchanges. */
export const SESSION_HANDOFF_RECENT_ROWS = 24;
/** Longest single message quoted in the handoff. */
export const SESSION_HANDOFF_MAX_MESSAGE_CHARS = 600;
/** Longest excerpt of one section of the expired session's notes. */
export const SESSION_HANDOFF_MAX_NOTE_SECTION_CHARS = 400;
/** Sections of the expired session's notes quoted in the handoff (headings from SESSION_MEMORY_TEMPLATE). */
export const SESSION_HANDOFF_NOTE_SECTIONS: readonly string[] = ['## Current State', '## Task / Request', '## Decisions Made', '## Files Touched'];
/** Runs this long of base64-looking characters are dropped from quoted messages. */
export const SESSION_HANDOFF_BASE64_MIN_RUN = 200;
/** Session metadata key: the memory scope the session was created for (proves who owned it later). */
export const SESSION_META_SCOPE_KEY = 'scopeKey';
/** Session metadata key: the automatically expired session whose handoff is still owed. */
export const SESSION_META_HANDOFF_FROM = 'handoffFrom';
/** Reply to /new or /reset when the previous session's handoff could not be discarded. */
export const SESSION_RESET_INCOMPLETE_TEXT = 'The conversation was cleared, but the reset could not be completed. Please send /new again.';

/** Longest caption sent with a reply attachment (Telegram and WhatsApp both cap captions at 1024). */
export const REPLY_CAPTION_MAX_CHARS = 1024;
/** Longest text chunk sent in one channel reply message (below Telegram's 4096 limit). */
export const REPLY_TEXT_CHUNK_MAX_CHARS = 4000;
/** Sent instead of a reply whose only content was attachments that could not be delivered. */
export const REPLY_MEDIA_UNDELIVERED_TEXT = 'The attachment could not be sent. Please try again.';
/** Largest attachment file read for delivery to a messaging channel (Telegram's bot upload limit). */
export const REPLY_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;
/**
 * File names the server's own media store writes (media/store.ts): a lowercase
 * UUIDv4 from crypto.randomUUID() and an alphanumeric extension of up to 10 characters.
 */
export const MEDIA_STORE_FILE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[A-Za-z0-9]{1,10}$/;
/** send_file refusal for a file outside the conversation's own folder (it could not be delivered). */
export const SEND_FILE_OUTSIDE_SCOPE_ERROR = 'This file cannot be sent as an attachment. Only a regular file inside this conversation\'s own folder (scopes/<scope>/, sub-folders included), reached without symlinks and not hard-linked elsewhere, can be sent. Shared files can be read but not sent; copy the file into the conversation\'s folder first.';

/**
 * A markdown link or image: `[text](target)` or `![alt](target)`. The text and
 * target classes exclude the `[ ] ( )` delimiters, so a failed match fails
 * fast (no catastrophic backtracking on model output); targets may contain
 * spaces (`[Q1 report](reports/Q1 report.docx)`).
 */
export const MARKDOWN_LINK_OR_IMAGE_RE = /!?\[[^\][]*\]\(([^)(\][]*)\)/g;
/** Link targets kept in reply text sent to messaging channels; every other target is a local reference and is removed. */
export const REPLY_KEPT_LINK_TARGET = /^(?:https?:\/\/|mailto:)/i;

/** Errors for scheduled delivery to a messaging channel that is not connected. */
export const SCHEDULED_CHANNEL_NOT_CONNECTED = {
  telegram: 'Telegram channel is not connected',
  whatsapp: 'WhatsApp not connected (status: disconnected)',
} as const;

/** Reply to an API turn whose account stopped being active while the request waited. */
export const API_ACCOUNT_UNAVAILABLE_TEXT = 'This account is no longer active.';

/** Reply when a model the request named is no longer available when the turn runs. */
export const REQUESTED_MODEL_UNAVAILABLE_TEXT = 'The requested model is not available. Nothing was sent to a model.';

/** Principal id of the system itself (scheduled jobs with no owner, internal work). */
export const SYSTEM_PRINCIPAL_ID = 'system';

/** Config path of the setting deciding who may choose a chat's model. */
export const MODEL_CHOICE_CONFIG_PATH = 'agent.modelChoice';

/** Reply to a request naming a model other than the one the administrator fixed. Nothing was sent to a model. */
export const REQUESTED_MODEL_FIXED_TEXT = 'The administrator has fixed the model; a different one cannot be requested. Nothing was sent to a model.';

/** Web chat reply when the model the picker showed is not the chat's model any more. Nothing was sent to a model. */
export const WEBCHAT_MODEL_CHANGED_MESSAGE = 'The model for this chat changed or is not available. Nothing was sent; check the model picker and send again.';
/** `chat.error` code for a web turn refused before any model call because the chat's model changed. */
export const WEBCHAT_MODEL_CHANGED_CODE = 'model_changed';
/** Tool result returned to a provider's tool callback after the turn was stopped; the tool did not run. */
export const SDK_TOOL_STOPPED_TEXT = 'The turn was stopped; this tool was not run.';
/** Replies a messaging channel may have queued or running at once; more are turned away. */
export const MESSAGING_MAX_PENDING_TURNS = 100;
/** Reply when a messaging channel already has the maximum number of replies waiting. */
export const MESSAGING_TOO_MANY_PENDING_TEXT = 'Too many messages are waiting for a reply. Please try again in a moment.';
/** How long a messaging channel waits for its replies to finish when it shuts down. */
export const MESSAGING_SHUTDOWN_DRAIN_MS = 5_000;
