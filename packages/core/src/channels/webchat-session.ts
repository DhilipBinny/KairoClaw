/**
 * Web chat session scoping and selection.
 *
 * A web conversation is identified by a bare session key chosen by the
 * browser, stored as `web:<clientId>:<key>` so two accounts never share one.
 * Selecting a stored session by id tells the connection which conversation
 * its next messages belong to, and whether it may continue it at all.
 */

import type { SessionRow } from '../db/repositories/session.js';
import { WEB_SELECTION_INVALID_KEY_MESSAGE, WEB_SELECTION_NOT_FOUND_MESSAGE } from '../constants.js';


/** Build the user-scoped chat_id for a web session. */
export function webChatId(clientId: string, sessionKey: string): string {
  return `web:${clientId}:${sessionKey}`;
}

/**
 * Derive the bare session key from a web chat_id, mirroring the UI's
 * sessionKeyFromChatId. Handles the scoped `web:<clientId>:<key>` form and the
 * legacy `web:<key>` form. Used so list responses never surface the clientId
 * segment as the session key.
 */
export function sessionKeyFromWebChatId(chatId: string | null | undefined): string {
  if (!chatId || !chatId.startsWith('web:')) return chatId || '';
  const rest = chatId.slice(4);
  const colon = rest.indexOf(':');
  return colon >= 0 ? rest.slice(colon + 1) : rest;
}

/** A session key must be a simple token (no colons — it is a chat_id segment). */
export function isValidSessionKey(key: string): boolean {
  return /^[A-Za-z0-9_-]{1,200}$/.test(key);
}

/**
 * Whether `clientId`/`clientRole` may access a stored web session.
 * - admin: any session.
 * - user-owned session (session.user_id set): only its owner.
 * - null-owner session (anonymous / gateway-token): only if its chat_id is in
 *   this client's namespace. This closes the leak where null-owner sessions
 *   were treated as world-readable.
 */
export function ownsWebSession(
  session: { user_id?: string | null; chat_id?: string | null },
  clientId: string,
  clientRole: string,
): boolean {
  if (clientRole === 'admin') return true;
  if (session.user_id) return session.user_id === clientId;
  return !!session.chat_id && session.chat_id.startsWith(`web:${clientId}:`);
}
/** What a connection may do with the conversation it selected. */
export type WebSelection =
  | { ok: true; sessionKey: string; sessionId: string | null; writable: boolean }
  | { ok: false; message: string };

/** Lookups `resolveWebSelection` needs; satisfied by SessionRepository. */
export interface WebSelectionSessions {
  getById(id: string, tenantId?: string): Promise<SessionRow | undefined>;
  findByChat(tenantId: string, channel: string, chatId: string): Promise<SessionRow | undefined>;
}

export interface WebSelectionRequest {
  tenantId: string;
  clientId: string;
  clientRole: string;
  sessionKey: unknown;
  sessionId?: unknown;
}

/**
 * Decide what a connection is switching to.
 *
 * Without a session id it is the client's own conversation for `sessionKey`
 * (new or existing) and always writable. With an id, the session must exist
 * in this tenant, be a web session and be readable by the client; an unknown
 * or forbidden id never falls back to the key. It is writable only when it is
 * the client's own current session for that key. An admin viewing someone
 * else's chat, an older session sharing the key, or a legacy unscoped chat is
 * read-only: sending there would silently continue a different conversation.
 */
export async function resolveWebSelection(sessions: WebSelectionSessions, req: WebSelectionRequest): Promise<WebSelection> {
  if (typeof req.sessionKey !== 'string' || !isValidSessionKey(req.sessionKey)) {
    return { ok: false, message: WEB_SELECTION_INVALID_KEY_MESSAGE };
  }
  const chatId = webChatId(req.clientId, req.sessionKey);
  const current = await sessions.findByChat(req.tenantId, 'web', chatId);
  if (req.sessionId === undefined || req.sessionId === null) {
    return { ok: true, sessionKey: req.sessionKey, sessionId: current?.id ?? null, writable: true };
  }
  if (typeof req.sessionId !== 'string') return { ok: false, message: WEB_SELECTION_NOT_FOUND_MESSAGE };
  const session = await sessions.getById(req.sessionId, req.tenantId);
  if (!session || session.channel !== 'web' || !ownsWebSession(session, req.clientId, req.clientRole)) {
    return { ok: false, message: WEB_SELECTION_NOT_FOUND_MESSAGE };
  }
  const writable = session.chat_id === chatId && current?.id === session.id;
  return { ok: true, sessionKey: req.sessionKey, sessionId: session.id, writable };
}
