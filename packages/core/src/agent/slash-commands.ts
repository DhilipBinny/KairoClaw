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
import { SESSION_COMMAND_LIST_MAX } from '../constants.js';
import { compactOnRequest } from './compaction.js';
import { invalidateSessionNotes, withSessionExtraction } from './session-memory.js';
import {
  handleSlashCommand as _handleSlashCommand,
  type SlashCommandResult,
  type CallLLMFn,
  type MessageStore,
  type SessionLister,
} from '@agw/agent-core';

export type { CallLLMFn } from '@agw/agent-core';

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
  const repo = new SessionRepository(db);
  return () => repo.listOwn(tenantId, actor.id, SESSION_COMMAND_LIST_MAX);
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
  const { db, config, session, tenantId, userId, callLLM, scopeKey, actor } = context;
  return _handleSlashCommand(command, text, {
    messageStore: repoToMessageStore(db, config.agent?.workspace || '', scopeKey),
    sessionStore: repoToSessionLister(db),
    config,
    session,
    tenantId,
    userId,
    callLLM,
    listVisibleSessions: boundSessionList(db, tenantId, actor),
    compact: () => compactOnRequest(session.id, config.model.primary, db, config, callLLM, tenantId, scopeKey),
  });
}
