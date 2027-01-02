/**
 * WebChat channel — Fastify WebSocket plugin.
 *
 * Registers a `/ws` WebSocket route and handles the webchat protocol:
 * auth, chat messages, session management, status, and cron CRUD.
 *
 * Compatible with the original webchat.js message format.
 */

import crypto from 'node:crypto';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { WebSocket } from '@fastify/websocket';
import type { InboundMessage, GatewayConfig } from '@agw/types';
import type { DatabaseAdapter } from '../db/index.js';
import type { AgentRunner } from './types.js';
import { AgentQueue } from '../queue/index.js';
import { ActiveTurns, TurnCancellation } from './active-turns.js';
import { isStopCommand, NOTHING_TO_STOP_TEXT, roleMayChooseModel, STOP_REQUESTED_TEXT } from '@agw/agent-core';
import { SessionRepository } from '../db/repositories/session.js';
import { MessageRepository } from '../db/repositories/message.js';
import { sessionTitle } from '../agent/session-title.js';
import { SESSION_TITLE_MAX_CHARS } from '../constants.js';
import { activeAccountRole, resolveWebchatKey, revalidateWebchatUser, parseFrame, type WebchatKeyResult } from './webchat-identity.js';
import { createModuleLogger, withTraceIdAsync, getTraceId } from '../observability/logger.js';
import { sanitizeInput, INPUT_MAX_LENGTH } from '@agw/security';
import { getModelShortName, shouldShowModelIndicator } from './utils.js';
import { prepareScreenedWebTurn } from './webchat-screening.js';
import { visibleHistory } from './webchat-history.js';
import {
  WEBCHAT_ACCOUNT_CHANGED_MESSAGE,
  WEBCHAT_ACCOUNT_INVALID_MESSAGE,
  WEBCHAT_TEMPORARY_FAILURE_MESSAGE,
  WEBCHAT_CONNECTION_CLOSED_MESSAGE,
  WS_CLOSE_INTERNAL_ERROR,
  WS_CLOSE_POLICY_VIOLATION,
  WEB_SELECTION_MISMATCH_MESSAGE,
  WEBCHAT_CLIENT_MSG_ID_RE,
  WEBCHAT_INPUT_REJECTED,
  WEBCHAT_FILE_ONLY_PROMPT,
  WEBCHAT_FILES_REJECTED_MESSAGE,
  WEBCHAT_MODEL_CHANGED_MESSAGE,
  WEBCHAT_MODEL_CHANGED_CODE,
  WEBCHAT_ATTACHMENTS_MAX,
  WEBCHAT_IMAGES_MAX,
  WEBCHAT_ATTACHMENT_MAX_BYTES,
  WEBCHAT_IMAGE_BYTES_TOTAL_MAX,
  REPLAY_IMAGE_MAX_BYTES,
  WEB_SELECTION_READ_ONLY_MESSAGE,
} from '../constants.js';

const log = createModuleLogger('channel.web');

/** Limits the browser checks before sending; the server enforces them regardless. */
const WEBCHAT_LIMITS = {
  textMaxChars: INPUT_MAX_LENGTH,
  attachmentsMax: WEBCHAT_ATTACHMENTS_MAX,
  imagesMax: WEBCHAT_IMAGES_MAX,
  attachmentMaxBytes: WEBCHAT_ATTACHMENT_MAX_BYTES,
  imageBytesTotalMax: WEBCHAT_IMAGE_BYTES_TOTAL_MAX,
  imageMaxBytes: REPLAY_IMAGE_MAX_BYTES,
};

// ─── Connected client tracking ──────────────────────────────

const clients = new Map<WebSocket, { sessionKey: string; clientId: string; role: string }>();

// Per-user session scoping helpers live in webchat-session.ts (re-exported for existing callers).
export { webChatId, sessionKeyFromWebChatId, isValidSessionKey, ownsWebSession } from './webchat-session.js';
import { webChatId, sessionKeyFromWebChatId, isValidSessionKey, ownsWebSession, resolveWebSelection } from './webchat-session.js';
import { changeWebModel, checkExpectedModel, liveSession, readExpectedModel, readWebModelState, type WebModelDeps } from './webchat-model.js';

/**
 * The client's correlation id for one send, as an object to spread into the
 * frames answering it; empty when absent or malformed.
 */
export function clientMsgIdField(raw: unknown): { clientMsgId?: string } {
  return typeof raw === 'string' && WEBCHAT_CLIENT_MSG_ID_RE.test(raw) ? { clientMsgId: raw } : {};
}

const MAX_WS_CONNECTIONS = 50;

export interface WebClientMeta { sessionKey: string; clientId: string; role: string }
export interface WebDeliveryFilter {
  /** Restrict to one bound session (scoped key). */
  sessionKey?: string;
  /** Restrict to the connections owned by this user id. */
  userId?: string;
  /** Restrict to admin-role connections. */
  adminOnly?: boolean;
}

/**
 * Pure recipient predicate — decides whether a connected client should receive
 * a message given a delivery filter. Centralizes the routing rules so proactive
 * / cron output reaches only the intended recipients, never every client (#191).
 */
export function webDeliveryMatches(meta: WebClientMeta, filter: WebDeliveryFilter): boolean {
  if (filter.userId !== undefined) return meta.clientId === filter.userId;
  if (filter.adminOnly) return meta.role === 'admin';
  if (filter.sessionKey !== undefined) return meta.sessionKey === filter.sessionKey;
  return true; // no filter → all authenticated clients
}

/** Send `message` to every live client matching `filter`; prune dead sockets. */
function sendToClients(message: Record<string, unknown>, filter: WebDeliveryFilter): void {
  const data = JSON.stringify(message);
  for (const [ws, meta] of clients) {
    try {
      if (ws.readyState === 1) {
        if (webDeliveryMatches(meta, filter)) ws.send(data);
      } else {
        clients.delete(ws);
      }
    } catch {
      clients.delete(ws);
    }
  }
}

/**
 * Broadcast a message to authenticated webchat clients.
 * If `sessionKey` is provided, only send to clients bound to that session.
 */
export function broadcastToWeb(message: Record<string, unknown>, sessionKey?: string): void {
  sendToClients(message, sessionKey !== undefined ? { sessionKey } : {});
}

/**
 * Deliver a message only to the connections owned by a specific user (#191).
 * Used to route proactive/cron output to its owner instead of broadcasting it
 * to every connected web client.
 */
export function broadcastToUser(userId: string, message: Record<string, unknown>): void {
  if (!userId) return;
  sendToClients(message, { userId });
}

/** Deliver a message only to admin-role connections (#191) — for ownerless
 * system-originated output that should not fan out to every user. */
export function broadcastToAdmins(message: Record<string, unknown>): void {
  sendToClients(message, { adminOnly: true });
}

// Periodic cleanup of dead WebSocket connections (every 60s)
let _cleanupInterval: ReturnType<typeof setInterval> | null = setInterval(() => {
  for (const [ws] of clients) {
    if (ws.readyState !== 1) {
      clients.delete(ws);
    }
  }
}, 60_000);

/** Stop the periodic dead-connection cleanup. Call during server shutdown. */
export function stopWebchatCleanup(): void {
  if (_cleanupInterval) {
    clearInterval(_cleanupInterval);
    _cleanupInterval = null;
  }
}

// ─── Helpers ────────────────────────────────────────────────

function safeTokenCompare(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  // Hash both values to fixed-length buffers — eliminates length-based timing leaks
  const hashA = new Uint8Array(crypto.createHash('sha256').update(String(a)).digest());
  const hashB = new Uint8Array(crypto.createHash('sha256').update(String(b)).digest());
  return crypto.timingSafeEqual(hashA, hashB);
}

// ─── Plugin ─────────────────────────────────────────────────

export interface WebchatPluginOptions {
  db: DatabaseAdapter;
  config: GatewayConfig;
  runner: AgentRunner;
  secretsStore?: { get: (ns: string, key: string) => string | undefined };
  /** Tenant the agent runner serves. Accounts of any other tenant are refused. */
  tenantId?: string;
  /** Provider credential check, for the model picker. */
  isProviderAvailable?: (prefix: string) => boolean;
  /** Resolves once the provider list is loaded, so the picker sees every configured key. */
  providersReady?: () => Promise<void>;
  /** Running replies shared with other channels, so a typed /stop reaches them. */
  activeTurns?: ActiveTurns;
}

/**
 * Fastify plugin that registers the `/ws` WebSocket route for WebChat.
 */
export const webchatPlugin: FastifyPluginAsync<WebchatPluginOptions> = async (app, opts) => {
  const { db, config, runner, secretsStore } = opts;
  const activeTurns = opts.activeTurns ?? new ActiveTurns();
  const tenantId = opts.tenantId || (config as unknown as Record<string, unknown>).tenantId as string || 'default';
  const queue = new AgentQueue();
  const sessionRepo = new SessionRepository(db);
  const messageRepo = new MessageRepository(db);
  const modelDeps: WebModelDeps = {
    config, sessions: sessionRepo, tenantId, isProviderAvailable: opts.isProviderAvailable,
    roleOf: (userId) => activeAccountRole(db, userId, tenantId),
  };

  // @fastify/websocket is registered at server level (index.ts)
  app.get('/ws', { websocket: true }, (socket: WebSocket, _req: FastifyRequest) => {
    if (clients.size >= MAX_WS_CONNECTIONS) {
      log.warn('WebSocket connection rejected: max connections reached');
      socket.close(1013, 'Too many connections');
      return;
    }

    const gatewayToken = secretsStore?.get('gateway', 'token') || config.gateway.token;
    let authenticated = !gatewayToken;
    let userResolved = false; // track if we've resolved the user identity
    // Set by the first successful auth frame. After that the socket keeps its
    // account: switching accounts needs a new connection.
    let identityFixed = false;
    // Hash of the key this socket signed in with; a rotated key ends the socket.
    let credentialHash: string | null = null;
    // Set on close so pending handlers never restore or run work for this socket.
    let closed = false;
    // Auth frames settle in the order received, and every other frame waits
    // for the auth in front of it.
    let authChain: Promise<void> = Promise.resolve();
    if (!gatewayToken) {
      log.warn({ category: 'auth' }, 'No gateway token configured — WebChat is unauthenticated');
    }
    // Unique per-connection id (collision-proof) used to namespace sessions in
    // gateway-token / unauthenticated mode. Replaced by the user UUID when the
    // client authenticates with a personal API key (#178).
    let clientId = `web-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    let clientRole: 'admin' | 'user' = 'user'; // resolved during auth
    let authAttempts = 0;
    let lastActivity = Date.now();
    // Conversation this connection sends to: chosen by chat.select, or by the
    // first chat.send for clients that never select.
    let boundSessionKey: string | null = null;
    /** Selection id of the latest confirmed writable selection; model frames must name it. */
    let boundSelectionId: string | null = null;
    // The selected conversation can be read but not continued (see resolveWebSelection).
    let viewReadOnly = false;
    // Only the latest chat.select may change the binding. Numbered when the
    // frame arrives, so a slow check of an earlier selection can't win.
    let selectSeq = 0;
    // Once a client selects, history is read only for what it selected.
    let selectsConversations = false;
    // In-flight agent runs for THIS connection, keyed by runId, so a chat.stop
    // (or disconnect) can cancel them (#181).
    const activeRuns = new Map<string, TurnCancellation>();

    // Per-connection chat rate limit (30 messages/minute)
    const CHAT_RATE_LIMIT = 30;
    const CHAT_RATE_WINDOW = 60_000; // 1 minute
    const chatTimestamps: number[] = [];

    // ── Keepalive + Idle timeout ─────────────────
    const IDLE_TIMEOUT = 15 * 60_000; // 15 minutes
    let isAlive = true;
    socket.on('pong', () => {
      isAlive = true;
    });
    const keepalive = setInterval(() => {
      // Check idle timeout
      if (Date.now() - lastActivity > IDLE_TIMEOUT) {
        log.debug({ clientId }, 'WebSocket idle timeout — disconnecting');
        retire();
        socket.close(1000, 'Idle timeout');
        return;
      }
      if (!isAlive) {
        retire();
        socket.terminate();
        return;
      }
      isAlive = false;
      // Idle sockets still receive pushes: drop them soon after their account
      // is deactivated, moved, demoted or its key rotated.
      void accountStillValid().catch(failClosed);
      try {
        socket.ping();
      } catch {
        /* ignore */
      }
    }, 30_000);

    // ── Utility: safe send ───────────────────────
    function safeSend(data: Record<string, unknown>): void {
      try {
        if (socket.readyState === 1) {
          socket.send(JSON.stringify(data));
        }
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        log.debug({ err: msg }, 'WebSocket send error');
      }
    }

    /** Stop serving this socket at once: no pushes, no new or running turns. */
    function retire(): void {
      closed = true;
      boundSelectionId = null;
      clients.delete(socket);
      for (const run of activeRuns.values()) run.stop();
      activeRuns.clear();
    }

    /** Drop the connection: its account can no longer be used here. */
    function closeForAccount(message: string): void {
      safeSend({ type: 'auth.error', message });
      retire();
      socket.close(WS_CLOSE_POLICY_VIOLATION, message);
    }

    /**
     * Refuse a presented key. In open mode the socket is already usable as
     * anonymous, so close it rather than let later frames run that way.
     */
    function refuseKey(message: string): void {
      if (authenticated) closeForAccount(message);
      else safeSend({ type: 'auth.error', message });
    }

    /** An auth lookup or revalidation failed: refuse to go on without knowing who this is. */
    function failClosed(err: unknown): void {
      log.error({ err: err instanceof Error ? err.message : String(err), clientId }, 'WebChat account check failed');
      safeSend({ type: 'error', message: WEBCHAT_TEMPORARY_FAILURE_MESSAGE });
      retire();
      socket.close(WS_CLOSE_INTERNAL_ERROR, WEBCHAT_TEMPORARY_FAILURE_MESSAGE);
    }

    /**
     * Whether a presented credential is acceptable without a personal account:
     * the gateway token, or no key at all when no gateway token is configured.
     */
    function anonymousCredentialValid(token: string | undefined): boolean {
      return token ? safeTokenCompare(token, gatewayToken) : !gatewayToken;
    }

    /** A repeated auth frame may only confirm the account already bound. */
    function confirmSameAccount(key: WebchatKeyResult, token: string | undefined): void {
      // The same account with a replaced key is not "the same": this socket is
      // bound to the old key and must reconnect with the new one.
      const same = userResolved
        ? key.kind === 'user' && key.id === clientId && key.credentialHash === credentialHash
        : key.kind === 'unknown' && anonymousCredentialValid(token);
      if (same) safeSend({ type: 'auth.ok', limits: WEBCHAT_LIMITS });
      else closeForAccount(WEBCHAT_ACCOUNT_CHANGED_MESSAGE);
    }

    /** Re-check a signed-in account before account-bound work, picking up role changes. */
    async function accountStillValid(): Promise<boolean> {
      if (!userResolved || closed) return !closed;
      const role = await revalidateWebchatUser(db, clientId, tenantId, credentialHash);
      if (!role) {
        closeForAccount(WEBCHAT_ACCOUNT_INVALID_MESSAGE);
        return false;
      }
      if (role !== clientRole) {
        clientRole = role;
        const meta = clients.get(socket);
        if (meta) clients.set(socket, { ...meta, role });
      }
      return true;
    }

    /**
     * Last check before a queued turn runs: the socket must still be open and
     * its account valid. Throws to skip the turn; a failed lookup closes the
     * socket without passing database details to the client.
     */
    async function admitQueuedTurn(): Promise<void> {
      let valid: boolean;
      try {
        valid = await accountStillValid();
      } catch (err) {
        failClosed(err);
        throw new Error(WEBCHAT_TEMPORARY_FAILURE_MESSAGE);
      }
      // Re-read after the await: teardown may have happened meanwhile.
      if (!valid || closed || socket.readyState !== 1) {
        throw new Error(WEBCHAT_CONNECTION_CLOSED_MESSAGE);
      }
    }

    /** Switch the conversation this connection sends to (chat.select). */
    async function handleSelect(msg: Record<string, unknown>, seq: number, requestId: string): Promise<void> {
      const selectionId = typeof msg.selectionId === 'string' ? msg.selectionId : null;
      selectsConversations = true;
      let result: Awaited<ReturnType<typeof resolveWebSelection>>;
      try {
        result = await resolveWebSelection(sessionRepo, {
          tenantId, clientId, clientRole, sessionKey: msg.sessionKey, sessionId: msg.sessionId,
        });
      } catch (err) {
        log.error({ err: err instanceof Error ? err.message : String(err), requestId }, 'WebChat selection failed');
        result = { ok: false, message: WEBCHAT_TEMPORARY_FAILURE_MESSAGE };
      }
      // A newer selection or a close while we looked it up wins.
      if (seq !== selectSeq || closed) return;
      if (!result.ok) {
        boundSelectionId = null;
        safeSend({ type: 'chat.select.error', selectionId, message: result.message, requestId });
        return;
      }
      viewReadOnly = !result.writable;
      boundSessionKey = result.writable ? result.sessionKey : null;
      boundSelectionId = result.writable ? selectionId : null;
      // Read-only views receive no run events; an empty routing key matches nothing.
      const routingKey = result.writable ? `${clientId}:${result.sessionKey}` : '';
      clients.set(socket, { sessionKey: routingKey, clientId, role: clientRole });
      safeSend({
        type: 'chat.selected',
        selectionId,
        sessionKey: result.sessionKey,
        sessionId: result.sessionId,
        writable: result.writable,
        requestId,
      });
    }

    /**
     * Show (chat.model) or change (chat.model.set) the open conversation's
     * model. Served only for the latest confirmed writable selection. A change
     * waits in the conversation's queue behind any turn already queued there.
     * A message still being prepared can land after it; the message's model
     * check then refuses it rather than running on a model the sender did not see.
     */
    async function handleModelFrame(msg: Record<string, unknown>, requestId: string): Promise<void> {
      const modelReqId = typeof msg.modelReqId === 'string' ? msg.modelReqId : null;
      const selectionId = typeof msg.selectionId === 'string' ? msg.selectionId : null;
      const reply = (fields: Record<string, unknown>) => safeSend({ type: 'chat.model.result', modelReqId, selectionId, requestId, ...fields });
      const caller = () => ({
        clientId, signedIn: userResolved,
        boundSessionKey: selectionId !== null && selectionId === boundSelectionId ? boundSessionKey : null,
      });
      try {
        await opts.providersReady?.();
        if (msg.type === 'chat.model') {
          reply(await readWebModelState(modelDeps, caller(), msg.sessionKey));
          return;
        }
        const key = typeof msg.sessionKey === 'string' ? msg.sessionKey : '';
        const change = await queue.enqueue(`${clientId}:${key}`, async () => {
          // It may have waited behind a reply: the socket and account must still hold.
          if (closed || !(await accountStillValid())) return null;
          return changeWebModel(modelDeps, caller(), msg.sessionKey, msg.model, msg.sessionId);
        });
        if (!change) return;
        reply({ ...change.state, ...(change.refused ? { refused: true, message: change.message } : {}) });
      } catch (err) {
        log.error({ err: err instanceof Error ? err.message : String(err), requestId }, 'WebChat model request failed');
        reply({ sessionKey: msg.sessionKey, available: false, failed: true, refused: true, message: WEBCHAT_TEMPORARY_FAILURE_MESSAGE });
      }
    }

    /** Whether the chat still runs on the model the sender's picker showed. */
    async function shownModelStillHolds(senderId: string, sessionKey: string, expected: { model: string; sessionId: string | null }): Promise<boolean> {
      await opts.providersReady?.();
      const row = liveSession(await sessionRepo.findByChat(tenantId, 'web', webChatId(senderId, sessionKey)), config);
      const mayChoose = roleMayChooseModel(config, await modelDeps.roleOf(senderId));
      return checkExpectedModel(expected, row, { id: senderId, mayChoose }, config, opts.isProviderAvailable).ok;
    }

    /** Send a conversation's stored messages (chat.history). */
    async function handleHistory(msg: Record<string, unknown>, historyId: string | undefined, requestId: string): Promise<void> {
      const sessionKey = (msg.sessionKey as string) || 'main';
      const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
      // Keyed lookups (indexed) — by ID first, then by the user-scoped
      // chatId. The previous 500-session scan missed sessions past the cap
      // and returned empty history for them (#186).
      let session = sessionId
        ? await sessionRepo.getById(sessionId, tenantId)
        : await sessionRepo.findByChat(tenantId, 'web', webChatId(clientId, sessionKey));
      // Also try matching by session ID passed as sessionKey (older
      // clients only: a selecting client names the exact session it wants).
      if (!session && !selectsConversations) {
        session = await sessionRepo.getById(sessionKey, tenantId);
      }
      // Restrict to web sessions (the old code filtered channel === 'web').
      if (session && session.channel !== 'web') session = undefined;
      // Ownership check: only return a session this client actually owns.
      // Applied uniformly so a missing session and a forbidden session are
      // indistinguishable (no existence oracle), and null-owner sessions
      // are scoped by chatId namespace rather than treated as public.
      if (!session || !ownsWebSession(session, clientId, clientRole)) {
        // Missing and forbidden look the same; `found: false` lets the
        // browser tell a new chat from one that is gone.
        safeSend({ type: 'chat.history.result', sessionKey, historyId, found: false, messages: [], requestId });
        return;
      }
      const limit = (msg.limit as number) || 50;
      const rows = await messageRepo.listBySession(session.id);
      // Display projection (see webchat-history.ts): reloaded history
      // matches what was shown live, including attachment-only replies.
      const messages = visibleHistory(rows, limit).map((m) => ({
        role: m.role,
        content: m.content?.slice(0, 5000),
        metadata: m.metadata ?? undefined,
      }));
      safeSend({ type: 'chat.history.result', sessionKey, sessionId: session.id, historyId, messages, requestId });
    }

    // ── Message handler ──────────────────────────
    /** Resolve the key in an auth frame. The first success fixes the account. */
    async function handleAuth(msg: Record<string, unknown>): Promise<void> {
      if (closed) return;
      authAttempts++;
      if (authAttempts > 5) {
        safeSend({ type: 'auth.error', message: 'Too many auth attempts' });
        socket.close(WS_CLOSE_POLICY_VIOLATION, 'Too many auth attempts');
        return;
      }
      const token = typeof msg.token === 'string' ? msg.token : undefined;
      const key = token ? await resolveWebchatKey(db, token, tenantId) : { kind: 'unknown' as const };
      if (identityFixed) {
        confirmSameAccount(key, token);
        return;
      }
      if (key.kind === 'inactive') {
        refuseKey('Account deactivated');
        return;
      }
      if (key.kind === 'user') {
        clientId = key.id;
        clientRole = key.role;
        credentialHash = key.credentialHash;
        userResolved = true;
      } else if (!anonymousCredentialValid(token)) {
        refuseKey('Invalid token');
        return;
      }
      if (closed) return;
      authenticated = true;
      identityFixed = true;
      clients.set(socket, { sessionKey: 'main', clientId, role: clientRole });
      safeSend({ type: 'auth.ok', limits: WEBCHAT_LIMITS });
      log.info({ clientId, clientRole }, 'WebChat client authenticated');
      return;
    }

    /** Any non-auth frame, once the auth frames in front of it have settled. */
    async function handleFrame(msg: Record<string, unknown>, frameSelectSeq: number): Promise<void> {
      if (closed) return;
      // Not authenticated and not an auth message
      if (!authenticated) {
        safeSend({ type: 'error', message: 'Not authenticated. Send { type: "auth", token: "..." }' });
        return;
      }
      if (msg.type !== 'ping' && !(await accountStillValid())) return;

      await withTraceIdAsync(async () => {
      const requestId = getTraceId()!;

      try {
        switch (msg.type) {
          // ── Chat message ─────────────────────
          case 'chat.send': {
            // Capture the identity once: a re-auth on this socket while the message
            // is being prepared must not mix two users' access in one turn.
            const senderId = clientId;
            const senderSignedIn = userResolved;
            // Echoed on the acknowledgement and on any refusal, so the browser
            // can settle exactly this message (restore its draft, unlock).
            const { clientMsgId } = clientMsgIdField(msg.clientMsgId);
            const refuse = (message: string, key?: string): void => {
              safeSend({ type: 'chat.error', ...(key ? { sessionKey: key } : {}), clientMsgId, message, requestId });
            };
            // Rate limit: max 30 chat messages per minute per connection
            const now = Date.now();
            while (chatTimestamps.length > 0 && chatTimestamps[0] < now - CHAT_RATE_WINDOW) {
              chatTimestamps.shift();
            }
            if (chatTimestamps.length >= CHAT_RATE_LIMIT) {
              refuse('Rate limit exceeded — max 30 messages per minute');
              return;
            }
            chatTimestamps.push(now);

            const sessionKey = (msg.sessionKey as string) || 'main';
            if (typeof sessionKey !== 'string' || !isValidSessionKey(sessionKey)) {
              refuse('Invalid session key');
              return;
            }

            // The session is namespaced by the connected client's identity so
            // two users never share a conversation (#178). This scoped key also
            // drives broadcast routing so typing/stream events stay within the
            // owning client's connections.
            const scopedKey = `${senderId}:${sessionKey}`;

            // Bind this connection to the first sessionKey it uses
            if (viewReadOnly) {
              refuse(WEB_SELECTION_READ_ONLY_MESSAGE, sessionKey);
              return;
            }
            if (!boundSessionKey) {
              boundSessionKey = sessionKey;
            } else if (boundSessionKey !== sessionKey) {
              refuse(WEB_SELECTION_MISMATCH_MESSAGE, sessionKey);
              return;
            }
            // Always refresh the broadcast-routing key from the LIVE clientId so
            // it can't go stale (e.g. after a mid-connection API-key re-auth that
            // upgrades the client identity).
            if (!closed) clients.set(socket, { sessionKey: scopedKey, clientId: senderId, role: clientRole });
            const rawText = typeof msg.text === 'string' ? msg.text.trim() : '';
            const hasFiles = Array.isArray(msg.files) && msg.files.length > 0;
            if (!rawText && !hasFiles) {
              refuse('Empty message', sessionKey);
              return;
            }
            // Refused rather than cut, so what runs is what the user wrote. The
            // bound applies after cleanup (normalization can lengthen text);
            // the raw check keeps that cleanup cheap.
            const tooLong = `Message too long (max ${INPUT_MAX_LENGTH.toLocaleString('en-US')} characters)`;
            if (rawText.length > INPUT_MAX_LENGTH * 2) {
              refuse(tooLong, sessionKey);
              return;
            }
            const cleanText = rawText ? sanitizeInput(rawText, Number.MAX_SAFE_INTEGER).trim() : '';
            if (cleanText.length > INPUT_MAX_LENGTH) {
              refuse(tooLong, sessionKey);
              return;
            }
            if (!cleanText && !hasFiles) {
              refuse('Empty message', sessionKey);
              return;
            }

            // A typed /stop (text alone: no files or inline images) cancels this
            // sender's running reply in the conversation now, instead of queueing behind it. Answered with a
            // control frame: it starts no run and finishes no reply bubble.
            const hasImages = Array.isArray(msg.images) && msg.images.length > 0;
            if (!hasFiles && !hasImages && isStopCommand(cleanText)) {
              const outcome = activeTurns.stop('web', webChatId(senderId, sessionKey), senderId);
              safeSend({
                type: 'chat.control', sessionKey, clientMsgId, requestId,
                text: outcome === 'stopping' ? STOP_REQUESTED_TEXT : NOTHING_TO_STOP_TEXT,
              });
              return;
            }

            // Load the sender's media and screen the user's text together with
            // attachment previews: both are model input. A files-only message
            // asks the model to look at them (no caption is shown).
            let turn: Awaited<ReturnType<typeof prepareScreenedWebTurn>>;
            try {
              turn = await prepareScreenedWebTurn(
                config.agent.workspace, senderSignedIn ? senderId : null,
                cleanText || WEBCHAT_FILE_ONLY_PROMPT, msg.images, msg.files,
              );
            } catch (err) {
              log.error({ err: err instanceof Error ? err.message : String(err), requestId }, 'WebChat attachment preparation failed');
              refuse('Could not read the attached files', sessionKey);
              return;
            }
            // Browsers that name their messages get every unusable file named
            // back and nothing runs; older callers keep the inline notices.
            if (clientMsgId && turn.rejected.length > 0) {
              safeSend({
                type: 'chat.error', sessionKey, clientMsgId, requestId,
                message: WEBCHAT_FILES_REJECTED_MESSAGE,
                rejected: turn.rejected,
              });
              return;
            }
            if (turn.injection.suspicious) {
              log.warn({ patterns: turn.injection.patterns, severity: turn.injection.maxSeverity, requestId }, 'Prompt injection patterns detected (webchat)');
            }
            if (turn.blocked) {
              refuse(WEBCHAT_INPUT_REJECTED, sessionKey);
              return;
            }

            // The model the sender's picker showed; the runner refuses the turn if the chat's differs.
            const expectedModel = readExpectedModel(msg.model, msg.modelSessionId, senderSignedIn);
            // Checked now too, so a stale picker is refused before acknowledgement
            // (the browser restores the draft); the runner checks again when the turn runs.
            if (expectedModel && !(await shownModelStillHolds(senderId, sessionKey, expectedModel))) {
              refuse(WEBCHAT_MODEL_CHANGED_MESSAGE, sessionKey);
              return;
            }

            const inbound: InboundMessage = {
              text: turn.text,
              channel: 'web',
              chatId: webChatId(senderId, sessionKey),
              chatType: 'private',
              userId: senderId,
              senderName: 'User',
              ...(turn.images.length > 0 ? { images: turn.images } : {}),
              ...(expectedModel ? { expectedModel } : {}),
            };

            // The socket may have closed while the message was prepared; its
            // close handler has already cancelled runs, so start none.
            if (closed) return;
            const runId = crypto.randomUUID().slice(0, 8);
            const cancel = new TurnCancellation();
            activeRuns.set(runId, cancel);
            safeSend({ type: 'chat.ack', runId, sessionKey, clientMsgId, requestId });

            // Broadcast typing only to THIS client's connections on the
            // scoped session — never to another user sharing a sessionKey name.
            broadcastToWeb({ type: 'chat.typing', sessionKey, requestId }, scopedKey);

            try {
              const showThinking = config.agent?.thinking?.showThinking?.web ?? true;
              // Serialize per SCOPED session (#178): two different users sharing
              // a sessionKey name (e.g. 'main') must not queue behind each other.
              const result = await queue.enqueue(scopedKey, async () => {
                // Stopped while it waited: it never runs.
                if (cancel.signal.aborted) return { text: null, aborted: true };
                // Re-check at dequeue: the account may have changed while queued.
                await admitQueuedTurn();
                if (cancel.signal.aborted) return { text: null, aborted: true };
                const active = activeTurns.start({ channel: 'web', chatId: String(inbound.chatId), actorId: senderId }, cancel);
                try {
                  return await runner(inbound, {
                    signal: cancel.signal,
                    closeCancellation: () => cancel.close(),
                    onDelta: (delta: string) => {
                      safeSend({
                        type: 'chat.delta',
                        runId,
                        sessionKey,
                        text: delta,
                        requestId,
                      });
                    },
                    onThinkingDelta: (config.agent?.thinking?.enabled && showThinking) ? (delta: string) => {
                      safeSend({
                        type: 'chat.thinking',
                        runId,
                        sessionKey,
                        text: delta,
                        requestId,
                      });
                    } : undefined,
                    onToolStart: (name: string, args: Record<string, unknown>) => {
                      safeSend({
                        type: 'chat.tool',
                        runId,
                        sessionKey,
                        status: 'start',
                        name,
                        args: Object.keys(args || {}),
                        requestId,
                      });
                    },
                    onToolEnd: (name: string, resultPreview: string) => {
                      safeSend({
                        type: 'chat.tool',
                        runId,
                        sessionKey,
                        status: 'end',
                        name,
                        preview: (resultPreview || '').slice(0, 200),
                        requestId,
                      });
                    },
                  });
                } finally {
                  active.release();
                }
              });

              // Refused before any model call (the chat's model changed after acknowledgement).
              if (result.modelMismatch) {
                safeSend({ type: 'chat.error', runId, sessionKey, clientMsgId, code: WEBCHAT_MODEL_CHANGED_CODE, message: result.text, requestId });
                return;
              }
              safeSend({
                type: 'chat.done',
                runId,
                sessionKey,
                text: result.text || '',
                usage: result.usage,
                ...(result.sessionId ? { sessionId: result.sessionId } : {}),
                ...(result.aborted ? { aborted: true } : {}),
                ...(result.media && result.media.length > 0 ? { media: result.media.map((a: any) => ({ type: a.type, fileName: a.fileName, mimeType: a.mimeType, caption: a.caption })) } : {}),
                ...(shouldShowModelIndicator(config.agent?.showModelIndicator?.web, result.userRole) && result.model
                  ? { modelShortName: getModelShortName(result.model) }
                  : {}),
                requestId,
              });
            } catch (e: unknown) {
              const errMsg = e instanceof Error ? e.message : String(e);
              log.error({ err: errMsg, runId, requestId }, 'WebChat agent error');
              safeSend({
                type: 'chat.error',
                runId,
                sessionKey,
                message: errMsg,
                requestId,
              });
            } finally {
              activeRuns.delete(runId);
            }
            break;
          }

          // ── Switch conversation ──────────────
          case 'chat.select': {
            await handleSelect(msg, frameSelectSeq, requestId);
            break;
          }

          // ── Model picker ─────────────────────
          case 'chat.model':
          case 'chat.model.set': {
            await handleModelFrame(msg, requestId);
            break;
          }

          // ── Stop an in-flight run (#181) ─────
          case 'chat.stop': {
            const stopId = typeof msg.runId === 'string' ? msg.runId : undefined;
            let stopped = 0;
            // Counts only replies newly stopped (not already stopping or finishing).
            if (stopId) {
              if (activeRuns.get(stopId)?.stop()) stopped = 1;
            } else {
              // No runId → stop everything in flight on this connection.
              for (const run of activeRuns.values()) { if (run.stop()) stopped++; }
            }
            safeSend({ type: 'chat.stopped', runId: stopId, stopped, requestId });
            break;
          }

          // ── Chat history ─────────────────────
          case 'chat.history': {
            const historyId = typeof msg.historyId === 'string' ? msg.historyId : undefined;
            try {
              await handleHistory(msg, historyId, requestId);
            } catch (err) {
              log.error({ err: err instanceof Error ? err.message : String(err), requestId }, 'WebChat history failed');
              safeSend({ type: 'chat.history.result', sessionKey: msg.sessionKey, historyId, failed: true, messages: [], requestId });
            }
            break;
          }

          // ── Session list ─────────────────────
          case 'sessions.list': {
            const sessions = await sessionRepo.listByTenant(tenantId, 100, { channel: 'web' });
            // Show only web chat sessions with actual messages
            // Non-admin users only see their own sessions
            const webSessions = sessions
              .filter((s) => s.turns > 0 && s.channel === 'web')
              .filter((s) => ownsWebSession(s, clientId, clientRole));

            // Batch-fetch first user message for titles
            const sIds = webSessions.map(s => s.id);
            const firstMessages = await messageRepo.firstUserMessages(sIds);

            const list = webSessions
              .sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''))
              .map((s) => {
                const chatKey = s.chat_id ? sessionKeyFromWebChatId(s.chat_id) : s.id;
                const title = sessionTitle(s.metadata, firstMessages.get(s.id), SESSION_TITLE_MAX_CHARS);
                return {
                  id: s.id,
                  sessionKey: chatKey,
                  channel: s.channel,
                  chatId: s.chat_id,
                  title,
                  turns: s.turns,
                  inputTokens: s.input_tokens,
                  outputTokens: s.output_tokens,
                  createdAt: s.created_at,
                  updatedAt: s.updated_at,
                };
              });
            safeSend({ type: 'sessions.list.result', sessions: list, requestId });
            break;
          }

          // ── Status ───────────────────────────
          case 'status': {
            safeSend({
              type: 'status.result',
              uptime: process.uptime(),
              model: config.model.primary,
              queue: queue.stats,
              requestId,
            });
            break;
          }

          // ── Ping / pong ──────────────────────
          case 'ping': {
            safeSend({ type: 'pong', ts: Date.now(), requestId });
            break;
          }

          default:
            safeSend({ type: 'error', message: `Unknown type: ${msg.type as string}`, requestId });
        }
      } catch (e: unknown) {
        const errMsg = e instanceof Error ? e.message : String(e);
        log.error({ err: errMsg, type: msg.type, requestId }, 'WebChat message handler error');
        // Failures after chat.ack are reported as chat.error inside the run, so a
        // chat.send failure here is still pre-run and belongs to that send.
        // Sent as a refusal of that send, so the browser restores its draft.
        if (msg.type === 'chat.send') {
          safeSend({ type: 'chat.error', message: 'Internal server error', requestId, ...clientMsgIdField(msg.clientMsgId) });
        } else {
          safeSend({ type: 'error', message: 'Internal server error', requestId });
        }
      }
      }); // withTraceIdAsync
    }

    socket.on('message', (raw: Buffer | string) => {
      lastActivity = Date.now();
      const msg = parseFrame(raw);
      if (!msg) {
        safeSend({ type: 'error', message: 'Invalid JSON' });
        return;
      }
      if (msg.type === 'auth') {
        authChain = authChain.then(() => handleAuth(msg)).catch(failClosed);
        return;
      }
      const frameSelectSeq = msg.type === 'chat.select' ? ++selectSeq : selectSeq;
      void authChain.then(() => handleFrame(msg, frameSelectSeq)).catch(failClosed);
    });

    // ── Cleanup ──────────────────────────────────
    socket.on('close', () => {
      closed = true;
      boundSelectionId = null;
      clearInterval(keepalive);
      clients.delete(socket);
      // Cancel any in-flight runs so a disconnect doesn't keep burning tokens (#181).
      for (const run of activeRuns.values()) run.stop();
      activeRuns.clear();
      log.debug({ clientId }, 'WebChat client disconnected');
    });

    socket.on('error', (err: Error) => {
      log.debug({ err: err.message, clientId }, 'WebSocket error');
      clients.delete(socket);
    });

    // ── Initial greeting ─────────────────────────
    if (authenticated) {
      // Open mode: usable now, but a client holding a key should still send it
      // and wait for the reply, which carries its account.
      clients.set(socket, { sessionKey: 'main', clientId, role: clientRole });
      safeSend({ type: 'auth.ok', greeting: true, limits: WEBCHAT_LIMITS });
    } else {
      safeSend({ type: 'auth.required' });
    }
  });

  log.info('WebChat WebSocket plugin registered on /ws');
};
