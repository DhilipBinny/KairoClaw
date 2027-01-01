/**
 * Handoff from a chat's previous session after it expired automatically.
 *
 * When a session idles out or passes the daily reset, the next message starts
 * a fresh session and the agent would otherwise have no idea what was being
 * worked on a minute ago. The replacement session records which session it
 * replaced; on its first ordinary turn the last few exchanges and the notes'
 * current-state sections of that session are quoted into the system prompt.
 *
 * The handoff is only given when the previous session provably belongs to the
 * same conversation and the same person or group, and it is dropped by /new
 * or /reset and after the first turn, so it never resurfaces later.
 */
import { PREVIOUS_SESSION_TAG } from '@agw/agent-core';
import { deriveGroupScopeKey, deriveScopeKey, isSafeScopeKey, readSessionMemory } from '@agw/memory-engine';
import { filterOutput } from '@agw/security';
import type { DatabaseAdapter } from '../db/index.js';
import { MessageRepository, type MessageRow } from '../db/repositories/message.js';
import { SessionRepository, type SessionRow } from '../db/repositories/session.js';
import {
  SESSION_HANDOFF_BASE64_MIN_RUN,
  SESSION_HANDOFF_MAX_CHARS,
  SESSION_HANDOFF_MAX_EXCHANGES,
  SESSION_HANDOFF_MAX_MESSAGE_CHARS,
  SESSION_HANDOFF_MAX_NOTE_SECTION_CHARS,
  SESSION_HANDOFF_NOTE_SECTIONS,
  SESSION_HANDOFF_RECENT_ROWS,
  SESSION_META_HANDOFF_FROM,
  SESSION_META_SCOPE_KEY,
} from '../constants.js';
import { historyRowKind } from './image-replay.js';
import { isGroupChatId } from './session-lifecycle.js';
import { sessionNotesSuperseded } from './session-memory.js';

/** Channels whose sessions are always fresh and never continue a conversation. */
const SYSTEM_CHANNELS: readonly string[] = ['cron', 'internal'];
const CONTEXT_SUMMARY_PREFIX = '[Context Summary';
const TRUNCATED = ' [...]';
const BINARY_OMITTED = '[binary data omitted]';
const BASE64_RUN = new RegExp(`(?:data:[\\w.+-]+/[\\w.+-]+;base64,)?[A-Za-z0-9+/=_-]{${SESSION_HANDOFF_BASE64_MIN_RUN},}`, 'g');
const WRAPPER_TAG = new RegExp(`<(/?)(${PREVIOUS_SESSION_TAG})`, 'gi');

/**
 * Initial metadata for a new chat session: the memory scope it was created
 * for (the later proof of who owned it) and, when it replaces an interactive
 * session that expired automatically, the pointer to that session.
 */
export function sessionCreationMetadata(
  expiredSessionId: string | null,
  channel: string,
  scopeKey: string | null,
): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  if (scopeKey) meta[SESSION_META_SCOPE_KEY] = scopeKey;
  if (expiredSessionId && !SYSTEM_CHANNELS.includes(channel)) meta[SESSION_META_HANDOFF_FROM] = expiredSessionId;
  return meta;
}

function parseMetadata(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** The expired session this one still owes a handoff from, if any. */
export function pendingHandoffFrom(session: Pick<SessionRow, 'metadata'>): string | null {
  const from = parseMetadata(session.metadata)[SESSION_META_HANDOFF_FROM];
  return typeof from === 'string' && from ? from : null;
}

/** Remove the handoff pointer from a metadata object (the only mutation the handoff makes). */
export function withoutHandoff(meta: Record<string, unknown>): void {
  delete meta[SESSION_META_HANDOFF_FROM];
}

/**
 * Sessions whose handoff a /new or /reset discarded but whose pointer could
 * not be removed. Never delivered in this process; entries exist only after a
 * failed metadata write and go once the pointer is removed, so the set stays tiny.
 */
const revokedHandoffs = new Set<string>();

/**
 * Drop the pending handoff pointer so it is never shown again. Goes through the
 * shared metadata helper so keys written meanwhile survive; not chat activity.
 */
export async function clearPendingHandoff(repo: SessionRepository, sessionId: string): Promise<void> {
  await repo.mutateMetadata(sessionId, withoutHandoff);
  revokedHandoffs.delete(sessionId);
}

/**
 * Discard a pending handoff as part of a reset. It stops being deliverable
 * before the pointer is removed, and stays undeliverable if removing it fails
 * (the error is rethrown so the reset is not reported as done).
 */
export async function revokePendingHandoff(repo: SessionRepository, sessionId: string): Promise<void> {
  revokedHandoffs.add(sessionId);
  await repo.mutateMetadata(sessionId, withoutHandoff);
  revokedHandoffs.delete(sessionId);
}

/** The chat a session is being looked at from. */
export interface ChatKey {
  tenantId: string;
  channel: string;
  chatId: string | null;
}

/**
 * The memory scope that provably belongs to `session`, judged only from the
 * session itself: a group chat's derived group scope, a linked owner's
 * account scope, or the scope recorded when it was created. Null when the
 * session is not from `chat` or its owner cannot be established (e.g. an
 * unlinked sender's session created before scopes were recorded).
 */
export function ownScopeOf(session: SessionRow, chat: ChatKey): string | null {
  if (session.tenant_id !== chat.tenantId || session.channel !== chat.channel) return null;
  if (!session.chat_id || session.chat_id !== chat.chatId) return null;
  if (isGroupChatId(session.chat_id)) {
    return session.user_id === null ? deriveGroupScopeKey(session.channel, session.chat_id) : null;
  }
  if (session.user_id !== null) return deriveScopeKey(session.channel, undefined, session.user_id);
  const saved = parseMetadata(session.metadata)[SESSION_META_SCOPE_KEY];
  return typeof saved === 'string' && isSafeScopeKey(saved) ? saved : null;
}

/** What an expired session leaves to the session that replaces it and to its session-end extraction. */
export interface SessionRollover {
  expiredSessionId: string;
  turns: number;
  /** Owner billed for the session-end extraction (none for group sessions). */
  userId: string | undefined;
  /**
   * Scope the session-end extraction writes to: the expired session's own,
   * never the incoming sender's (in a shared chat the next message can come
   * from someone else). Null when its owner cannot be established.
   */
  extractionScope: string | null;
}

/** The rollover for `expired`, judged only from the expired session itself. */
export function sessionRollover(expired: SessionRow, chat: ChatKey): SessionRollover {
  return {
    expiredSessionId: expired.id,
    turns: expired.turns,
    userId: expired.user_id ?? undefined,
    extractionScope: ownScopeOf(expired, chat),
  };
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - TRUNCATED.length) + TRUNCATED : text;
}

/** Message text safe to quote: no embedded binary, secrets redacted, bounded. */
function quotable(text: string, max: number): string {
  return clip(filterOutput(text.replace(BASE64_RUN, BINARY_OMITTED)).trim(), max);
}

/** A genuine user message or a final assistant reply (not tool work, summaries or restored files). */
function isConversational(row: MessageRow): boolean {
  if (!row.content?.trim()) return false;
  if (row.role === 'assistant') return !row.tool_calls;
  return row.role === 'user' && historyRowKind(row) === 'turn' && !row.content.startsWith(CONTEXT_SUMMARY_PREFIX);
}

/** The last exchanges, each rendered as one string, oldest first. */
function recentExchanges(rows: readonly MessageRow[]): string[] {
  const exchanges: string[][] = [];
  for (const row of rows.filter(isConversational)) {
    const line = `${row.role === 'user' ? 'User' : 'Assistant'}: ${quotable(row.content, SESSION_HANDOFF_MAX_MESSAGE_CHARS)}`;
    if (row.role === 'user' || exchanges.length === 0) exchanges.push([line]);
    else exchanges.at(-1)!.push(line);
  }
  return exchanges.slice(-SESSION_HANDOFF_MAX_EXCHANGES).map(lines => lines.join('\n'));
}

/** The body of one `## ` section of the notes, or '' when missing or still the template placeholder. */
function noteSection(notes: string, heading: string): string {
  const start = notes.indexOf(`${heading}\n`);
  if (start < 0) return '';
  const body = notes.slice(start + heading.length + 1);
  const end = body.search(/^## /m);
  const text = (end < 0 ? body : body.slice(0, end)).trim();
  return /^\((none|no activity yet|no entries)\)$/i.test(text) ? '' : text;
}

function notesExcerpt(notes: string): string {
  return SESSION_HANDOFF_NOTE_SECTIONS
    .map(heading => [heading, quotable(noteSection(notes, heading), SESSION_HANDOFF_MAX_NOTE_SECTION_CHARS)] as const)
    .filter(([, body]) => body)
    .map(([heading, body]) => `${heading.replace(/^## /, '#### ')}\n${body}`)
    .join('\n');
}

/** Notes first, then as many of the newest exchanges as fit, within the overall cap. */
function assemble(notes: string, exchanges: string[]): string {
  const parts: string[] = notes ? [`### Notes\n${notes}`] : [];
  const kept: string[] = [];
  let used = parts.join('').length + '### Last messages\n'.length;
  for (let i = exchanges.length - 1; i >= 0; i--) {
    if (used + exchanges[i]!.length + 2 > SESSION_HANDOFF_MAX_CHARS) break;
    kept.unshift(exchanges[i]!);
    used += exchanges[i]!.length + 2;
  }
  if (kept.length > 0) parts.push(`### Last messages\n${kept.join('\n\n')}`);
  const text = parts.join('\n\n').replace(WRAPPER_TAG, '&lt;$1$2');
  return clip(text, SESSION_HANDOFF_MAX_CHARS);
}

export interface HandoffContext {
  db: DatabaseAdapter;
  workspace: string;
  session: SessionRow;
  channel: string;
  scopeKey: string | null | undefined;
  ephemeral: boolean;
}

/**
 * The handoff text for this session's first turn, or null when there is none
 * or the previous session cannot be shown to be the same person's or group's.
 */
export async function buildSessionHandoff(ctx: HandoffContext): Promise<string | null> {
  const from = pendingHandoffFrom(ctx.session);
  // turns > 0: a pointer that failed to clear is never delivered twice.
  if (!from || ctx.session.turns > 0 || ctx.ephemeral || !ctx.scopeKey || SYSTEM_CHANNELS.includes(ctx.channel)) return null;
  if (revokedHandoffs.has(ctx.session.id)) return null;
  const chat = { tenantId: ctx.session.tenant_id, channel: ctx.session.channel, chatId: ctx.session.chat_id };
  // Both sessions must be the current sender's (or group's): the replacement may
  // have been created by someone else, e.g. with a command that did not consume it.
  if (ownScopeOf(ctx.session, chat) !== ctx.scopeKey) return null;
  const previous = await new SessionRepository(ctx.db).getById(from, ctx.session.tenant_id);
  if (!previous || ownScopeOf(previous, chat) !== ctx.scopeKey) return null;
  const rows = await new MessageRepository(ctx.db).listRecentBySession(previous.id, SESSION_HANDOFF_RECENT_ROWS);
  // Notes a reset or deleted message superseded stay out, even if their file could not be removed.
  const notes = sessionNotesSuperseded(previous) ? '' : notesExcerpt(readSessionMemory(ctx.workspace, ctx.scopeKey, previous.id));
  const text = assemble(notes, recentExchanges(rows));
  return text.trim() ? text : null;
}
