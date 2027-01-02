/**
 * Agent-core constants — values used within @agw/agent-core only.
 */

/** Reply to `/sessions` when the caller is not a verified account in a private chat. */
export const SESSIONS_PRIVATE_ACCOUNT_REQUIRED_TEXT =
  'Session lists are only available to a linked account in a private chat.';

/** Channel names shown in a `/sessions` reply; unknown channels show as stored. */
export const SESSION_CHANNEL_LABELS: Readonly<Record<string, string>> = {
  web: 'Web',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  api: 'API',
};

/** Timezone used for `/sessions` dates when none is configured or it is invalid. */
export const SESSION_LIST_FALLBACK_TIMEZONE = 'UTC';

/** Session metadata field holding the model a conversation chose with `/model`. */
export const SESSION_MODEL_OVERRIDE_KEY = 'model_override';

/**
 * Session metadata field recording the model a permitted person saved with
 * `/model` or the web picker. A group's choice counts only when this matches
 * it: groups could save one before choosing a model had any rules, and such
 * an unconfirmed choice stays dormant until a linked admin saves it again.
 */
export const SESSION_MODEL_CONFIRMED_KEY = 'model_override_confirmed';

/** `/model` argument that clears a conversation's choice and returns it to routing or the primary. */
export const MODEL_AUTO_ARGUMENT = 'auto';

/** Reply to a `/model` change from a caller the host does not let change this conversation's model. */
export const MODEL_CHANGE_NOT_ALLOWED_TEXT =
  'Only the chat owner can change the model here. In a group, only a linked admin account can.';

/** Values of `agent.modelChoice`: nobody, admins only, or admins and users may choose a chat's model. */
export const MODEL_CHOICE_MODES = ['off', 'admin_only', 'all'] as const;

/** `agent.modelChoice` when unset, for new and upgraded installs alike. */
export const DEFAULT_MODEL_CHOICE = 'admin_only' satisfies (typeof MODEL_CHOICE_MODES)[number];

/** Account roles that may choose a chat's model when `agent.modelChoice` is `all`. */
export const MODEL_CHOICE_ROLES_ALL: readonly string[] = ['admin', 'user'];

/** Reply to a model change the workspace's model choice setting does not allow this caller. */
export const MODEL_CHOICE_MANAGED_TEXT =
  'Model choice is managed by the workspace administrator. Use /model to see the current setting.';

/** Reply when a `/model` change could not be stored because the chat changed meanwhile. */
export const MODEL_CHANGE_FAILED_TEXT = 'This chat changed while the model was being switched. Nothing was changed; try again.';

/** Reply to a typed `/stop` that signalled the conversation's running reply. */
export const STOP_REQUESTED_TEXT = 'Stopping…';
/** Reply to a typed `/stop` when no reply is running in the conversation (or it was already stopping). */
export const NOTHING_TO_STOP_TEXT = 'No active generation.';
/** Reply to a `/compact` stopped before it changed anything. */
export const COMPACTION_STOPPED_TEXT = 'Compaction stopped; the conversation was not changed.';
