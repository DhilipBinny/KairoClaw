/**
 * Re-export shim — delegates to @agw/agent-core.
 *
 * Wraps handleSlashCommand to accept `db: DatabaseAdapter` and internally
 * construct the MessageStore and SessionLister interfaces.
 */

export type { SlashCommandResult } from '@agw/agent-core';

import type { GatewayConfig, DatabaseAdapter } from '@agw/types';
import type { SessionActor, SessionRow } from '../db/repositories/session.js';
import { SessionRepository } from '../db/repositories/session.js';
import { MessageRepository } from '../db/repositories/message.js';
import { SESSION_COMMAND_LIST_MAX, SESSION_COMMAND_TITLE_MAX_CHARS } from '../constants.js';
import { sessionTitle } from './session-title.js';
import { compactOnRequest } from './compaction.js';
import { getDailyImageUsage } from '../image-generation/daily-usage.js';
import { createModuleLogger } from '../observability/logger.js';
import { invalidateSessionNotes, withSessionExtraction } from './session-memory.js';
import {
  baseModel,
  selectModel,
  type PinRule,
  type ProviderAvailability,
  handleSlashCommand as _handleSlashCommand,
  type SlashCommandResult,
  type CallLLMFn,
  type MessageStore,
  type SessionLister,
  type DailyImageCount,
  type SessionListEntry,
} from '@agw/agent-core';

export type { CallLLMFn } from '@agw/agent-core';

const log = createModuleLogger('system');

/** Context needed by slash command handlers (backward-compatible). */
export interface SlashCommandContext {
  db: DatabaseAdapter;
  config: GatewayConfig;
  session: SessionRow;
  tenantId: string;
  userId?: string;
  callLLM?: CallLLMFn;
  /** Memory scope of the chat; lets `/compact` use and maintain the session notes. */
  scopeKey?: string | null;
  /** Verified private caller (see `derivePrivateActor`); without it `/sessions` is refused. */
  actor?: SessionActor | null;
  /** Provider credential check, so `/model` and `/status` report unreachable choices. */
  isProviderAvailable?: ProviderAvailability;
  /** Whether this caller may change the conversation's model (see `mayChangeSessionModel`). */
  canChangeModel?: boolean;
  /** Whether the model choice setting lets this caller choose (see `mayChooseModel`). */
  modelChoiceAllowed?: boolean;
  /** Whether the setting still lets this chat's stored choice count (see `sessionPinApplies`). */
  modelPinApplies?: PinRule;
  /** The turn's cancellation; a stopped `/compact` leaves the history unchanged. */
  signal?: AbortSignal;
}

/**
 * Adapt a MessageRepository to the MessageStore interface. Clearing the
 * history (/new, /reset) also invalidates the session notes that describe it.
 */
function repoToMessageStore(db: DatabaseAdapter, workspace: string, scopeKey: string | null | undefined): MessageStore {
  const repo = new MessageRepository(db);
  return {
    listBySession: (sessionId, limit) => repo.listBySession(sessionId, limit),
    listSinceId: (sessionId, sinceId) => repo.listSinceId(sessionId, sinceId),
    create: (msg) => repo.create(msg),
    // /new and /reset clear history; serialize with compaction's snapshot rewrite.
    deleteBySession: (sessionId) => withSessionExtraction(sessionId, async () => {
      await repo.deleteBySession(sessionId);
      await invalidateSessionNotes({ db, workspace, sessionId, scopeKey });
    }),
    updateContent: (id, content) => repo.updateContent(id, content),
  };
}

/** Adapt a SessionRepository to the SessionLister interface. */
function repoToSessionLister(db: DatabaseAdapter): SessionLister {
  const repo = new SessionRepository(db);
  return {
    mutateMetadata: (id, mutate, opts) => repo.mutateMetadata(id, mutate, opts),
  };
}

/**
 * The verified caller's own sessions, bound to the tenant; undefined (deny)
 * without a caller. Admins get their own list here too: the full tenant list
 * belongs on the admin dashboard, not in a chat window.
 */
function boundSessionList(db: DatabaseAdapter, tenantId: string, actor: SessionActor | null | undefined) {
  if (!actor) return undefined;
  return async (): Promise<SessionListEntry[]> => {
    const sessions = await new SessionRepository(db).listOwn(tenantId, actor.id, SESSION_COMMAND_LIST_MAX);
    const firstMessages = await new MessageRepository(db).firstUserMessages(sessions.map((s) => s.id));
    return sessions.map((s) => ({
      channel: s.channel,
      title: sessionTitle(s.metadata, firstMessages.get(s.id), SESSION_COMMAND_TITLE_MAX_CHARS),
      turns: s.turns,
      updatedAt: s.updated_at,
    }));
  };
}

/**
 * Today's image count for the verified private caller only; undefined (line
 * omitted) for groups, scheduled and unlinked callers. A failed read is logged
 * and omitted so the rest of `/status` still renders.
 */
function boundImageUsage(db: DatabaseAdapter, tenantId: string, config: GatewayConfig, actor: SessionActor | null | undefined) {
  if (!actor) return undefined;
  return async (): Promise<DailyImageCount | null> => {
    try {
      return await getDailyImageUsage(db, tenantId, actor.id, config);
    } catch (e: unknown) {
      log.error({ err: e instanceof Error ? e.message : String(e) }, 'Failed to read today\'s image usage for /status');
      return null;
    }
  };
}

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
  const { db, config, session, tenantId, userId, callLLM, scopeKey, actor, isProviderAvailable } = context;
  const compactModel = baseModel(selectModel(config, session.metadata, isProviderAvailable, context.modelPinApplies ?? true), config);
  return _handleSlashCommand(command, text, {
    messageStore: repoToMessageStore(db, config.agent?.workspace || '', scopeKey),
    sessionStore: repoToSessionLister(db),
    config,
    session,
    tenantId,
    userId,
    callLLM,
    listVisibleSessions: boundSessionList(db, tenantId, actor),
    imageUsageToday: boundImageUsage(db, tenantId, config, actor),
    compact: () => compactOnRequest(session.id, compactModel, db, config, callLLM, tenantId, scopeKey, context.signal),
    isProviderAvailable,
    canChangeModel: context.canChangeModel,
    modelChoiceAllowed: context.modelChoiceAllowed,
    modelPinApplies: context.modelPinApplies,
    signal: context.signal,
  });
}
