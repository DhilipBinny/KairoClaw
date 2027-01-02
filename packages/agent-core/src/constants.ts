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
