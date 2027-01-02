/**
 * Slash command handler.
 *
 * Parses and executes commands like /reset, /status, /help, /model,
 * /sessions, /compact, /cron. Returns null if the text is not a
 * recognised slash command.
 */

import type { GatewayConfig } from '@agw/types';
import type { SessionRow } from '@agw/memory-engine';
import { estimateMessageTokens } from '@agw/memory-engine';
import {
  needsCompaction,
  checkAndCompact,
  type CallLLMFn,
  type MessageStore,
  type CompactionResult,
} from './compaction.js';
import { SESSIONS_PRIVATE_ACCOUNT_REQUIRED_TEXT } from './constants.js';

// ── Session store interface (subset of SessionRepository) ────
export interface SessionLister {
  /** Read-modify-write metadata under the session's lock; `touch` marks it as chat activity. */
  mutateMetadata(id: string, mutate: (meta: Record<string, unknown>) => void, opts?: { touch?: boolean }): Promise<unknown>;
}

/** Images charged to an account today (UTC), including calls in flight, and its daily limit. */
export interface DailyImageCount {
  count: number;
  limit: number;
}

/** Context needed by slash command handlers. */
export interface SlashCommandContext {
  messageStore: MessageStore;
  sessionStore: SessionLister;
  config: GatewayConfig;
  session: SessionRow;
  tenantId: string;
  userId?: string;
  callLLM?: CallLLMFn;
  /**
   * Sessions the verified caller may see, already bound by the host to the
   * tenant and the caller's account. Absent means `/sessions` is refused.
   */
  listVisibleSessions?: () => Promise<SessionRow[]>;
  /**
   * The verified private caller's image count today (UTC) against their daily
   * limit, bound by the host. Absent (groups, scheduled and unlinked callers)
   * or failing means `/status` leaves the line out.
   */
  imageUsageToday?: () => Promise<DailyImageCount | null>;
  /**
   * Host-provided compaction for `/compact`, carrying the database, memory
   * scope and session-memory coverage. Without it `/compact` runs a bare
   * compaction that never uses the session notes.
   */
  compact?: () => Promise<CompactionResult>;
}

/** Result of a slash command. */
export interface SlashCommandResult {
  text: string;
  /** The conversation was cleared (/new, /reset): per-conversation state should be dropped too. */
  reset?: boolean;
}

const SLASH_COMMANDS: Record<string, string> = {
  '/new': 'reset',
  '/reset': 'reset',
  '/status': 'status',
  '/stop': 'stop',
  '/compact': 'compact',
  '/model': 'model',
  '/help': 'help',
  '/sessions': 'sessions',
};

/**
 * Parse and execute a slash command.
 *
 * @returns The command result, or `null` if the text is not a slash command.
 */
export async function handleSlashCommand(
  command: string,
  text: string,
  context: SlashCommandContext,
): Promise<SlashCommandResult | null> {
  const action = SLASH_COMMANDS[command.toLowerCase()];
  if (!action) return null;

  const { messageStore, sessionStore, config, session } = context;

  if (action === 'reset') {
    // Delete messages for the session — the caller creates a new session
    await messageStore.deleteBySession(session.id);
    return {
      text: `Session reset. New session: \`${session.id.slice(0, 8)}\``,
      reset: true,
    };
  }

  if (action === 'status') {
    return { text: await formatStatus(context) };
  }

  if (action === 'stop') {
    return { text: 'Stopped.' };
  }

  if (action === 'compact') {
    try {
      const result = context.compact
        ? await context.compact()
        : await checkAndCompact(session.id, config.model.primary, messageStore, undefined, config, context.callLLM, context.tenantId);
      if (result.compacted) {
        const methodLabel = result.method === 'soft-clean' ? 'Soft clean' : 'Compacted';
        return {
          text: `${methodLabel}: ${result.oldMessageCount} -> ${result.newMessageCount} messages (${result.method}), saved ~${(result.tokensSaved ?? 0).toLocaleString()} tokens`,
        };
      }
      return {
        text: `No compaction needed (${(result.tokens ?? 0).toLocaleString()} tokens, threshold: ${(result.threshold ?? 0).toLocaleString()})`,
      };
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return { text: `Compaction error: ${msg}` };
    }
  }

  if (action === 'model') {
    const newModel = text.trim();
    if (!newModel) {
      let metadata: Record<string, unknown> = {};
      try { metadata = JSON.parse(session.metadata || '{}'); } catch { /* corrupt metadata, use empty */ }
      const sessionOverride = metadata.model_override || null;
      return {
        text: `Current model: \`${sessionOverride || config.model.primary}\`${sessionOverride ? ' (session override)' : ''}\nUsage: \`/model provider/model-name\``,
      };
    }
    // Validate against known models from fallback chain + primary + routing models
    const routing = config.agent?.routing;
    const knownModels = [
      config.model.primary,
      ...(config.model.fallbackChain || []),
      ...(routing?.fastModel ? [routing.fastModel] : []),
      ...(routing?.powerfulModel ? [routing.powerfulModel] : []),
    ].filter(Boolean);
    if (!knownModels.includes(newModel)) {
      return {
        text: `Unknown model: \`${newModel}\`\nAvailable: ${knownModels.map(m => `\`${m}\``).join(', ')}`,
      };
    }
    // Store per-session override in metadata instead of mutating global config
    await sessionStore.mutateMetadata(session.id, (meta) => { meta.model_override = newModel; }, { touch: true });
    return {
      text: `Model switched for this session: \`${newModel}\``,
    };
  }

  if (action === 'help') {
    return {
      text:
        `**Available Commands**\n` +
        `- \`/new\` — Reset session\n` +
        `- \`/status\` — Show session status\n` +
        `- \`/model [provider/model]\` — Switch model\n` +
        `- \`/compact\` — Force context compaction\n` +
        `- \`/sessions\` — List your sessions (private chat)\n` +
        `- \`/stop\` — Stop current generation\n` +
        `- \`/help\` — Show this help`,
    };
  }

  if (action === 'sessions') {
    if (!context.listVisibleSessions) return { text: SESSIONS_PRIVATE_ACCOUNT_REQUIRED_TEXT };
    return { text: formatSessionList(await context.listVisibleSessions()) };
  }

  return null;
}

/** Render the `/sessions` reply for sessions the caller is allowed to see. */
function formatSessionList(sessions: SessionRow[]): string {
  const lines = sessions.map((s) => {
    const totalTokens = (s.input_tokens || 0) + (s.output_tokens || 0);
    return `- \`${s.channel}:${s.chat_id ?? 'main'}\` — ${s.turns || 0} turns, ${totalTokens} tokens`;
  });
  return `**Active Sessions** (${sessions.length})\n${lines.join('\n') || 'None'}`;
}

/** Render the `/status` reply; the image line appears only when the host can read it. */
async function formatStatus(context: SlashCommandContext): Promise<string> {
  const { messageStore, config, session } = context;
  const messages = await messageStore.listBySession(session.id);
  const tokenEst = estimateMessageTokens(messages);
  const modelName = config.model?.primary || 'default';
  const compaction = await needsCompaction(session.id, modelName, messageStore, config);
  const images = await readImageUsage(context);
  return (
    `**Session Status**\n` +
    `- Key: ${session.channel}:${session.chat_id ?? 'main'}\n` +
    `- Session: ${session.id.slice(0, 8)}\n` +
    `- Turns: ${session.turns}\n` +
    `- Messages: ${messages.length}\n` +
    `- Tokens (est): ${tokenEst.toLocaleString()}\n` +
    `- Tokens: ${(session.input_tokens || 0).toLocaleString()} in / ${(session.output_tokens || 0).toLocaleString()} out\n` +
    `- Model: ${modelName}\n` +
    `- Compaction: ${compaction.needed ? 'needed' : 'ok'}\n` +
    (images ? `- Images today: ${images.count}/${images.limit} (UTC)\n` : '') +
    `- Updated: ${session.updated_at}`
  );
}

/** The host's image count, or null if it is not offered or the read fails (the host logs the cause). */
async function readImageUsage(context: SlashCommandContext): Promise<DailyImageCount | null> {
  if (!context.imageUsageToday) return null;
  try {
    return await context.imageUsageToday();
  } catch {
    return null;
  }
}
