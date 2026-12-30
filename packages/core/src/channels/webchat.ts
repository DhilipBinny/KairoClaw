/**
 * WebChat channel — Fastify WebSocket plugin.
 *
 * Registers a `/ws` WebSocket route and handles the webchat protocol:
 * auth, chat messages, session management, status, and cron CRUD.
 *
 * Compatible with the original webchat.js message format.
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { WebSocket } from '@fastify/websocket';
import type { InboundMessage, GatewayConfig } from '@agw/types';
import type { DatabaseAdapter } from '../db/index.js';
import type { AgentRunner } from './types.js';
import { AgentQueue } from '../queue/index.js';
import { SessionRepository } from '../db/repositories/session.js';
import { MessageRepository } from '../db/repositories/message.js';
import { findUserByApiKey } from '../auth/keys.js';
import { createModuleLogger, withTraceIdAsync, getTraceId } from '../observability/logger.js';
import { sanitizeInput, detectPromptInjection, prefixInjectionWarning } from '@agw/security';
import { getModelShortName, shouldShowModelIndicator } from './utils.js';

const log = createModuleLogger('channel.web');

// ─── Connected client tracking ──────────────────────────────

const clients = new Map<WebSocket, { sessionKey: string; clientId: string; role: string }>();

// ─── Per-user session scoping (#178) ────────────────────────
// A web session id is namespaced by the connected client's identity so two
// users can never share the same conversation/context. `clientId` is the
// authenticated user's UUID (API-key auth) or a unique per-connection id
// (gateway-token / unauthenticated mode) — neither contains a colon, and
// `sessionKey` is validated to contain no colon, so the three parts are
// unambiguous.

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
}

/**
 * Fastify plugin that registers the `/ws` WebSocket route for WebChat.
 */
export const webchatPlugin: FastifyPluginAsync<WebchatPluginOptions> = async (app, opts) => {
  const { db, config, runner, secretsStore } = opts;
  const tenantId = (config as unknown as Record<string, unknown>).tenantId as string || 'default';
  const queue = new AgentQueue();
  const sessionRepo = new SessionRepository(db);
  const messageRepo = new MessageRepository(db);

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
    let boundSessionKey: string | null = null; // set on first chat.send, immutable after
    // In-flight agent runs for THIS connection, keyed by runId, so a chat.stop
    // (or disconnect) can cancel them (#181).
    const activeRuns = new Map<string, AbortController>();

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
        clients.delete(socket);
        socket.close(1000, 'Idle timeout');
        return;
      }
      if (!isAlive) {
        clients.delete(socket);
        socket.terminate();
        return;
      }
      isAlive = false;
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

    // ── Message handler ──────────────────────────
    socket.on('message', async (raw: Buffer | string) => {
      lastActivity = Date.now();
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString()) as Record<string, unknown>;
      } catch {
        safeSend({ type: 'error', message: 'Invalid JSON' });
        return;
      }

      // Auth message — resolve user identity from API key
      if (msg.type === 'auth') {
        if (authenticated && userResolved) {
          safeSend({ type: 'auth.ok' });
          return;
        }
        authAttempts++;
        if (authAttempts > 5) {
          safeSend({ type: 'auth.error', message: 'Too many auth attempts' });
          socket.close(1008, 'Too many auth attempts');
          return;
        }
        const token = msg.token as string | undefined;
        // Check against gateway token first
        let authValid = authenticated || safeTokenCompare(token, gatewayToken);
        // Always try to resolve user from API key — sets stable UUID for scoping
        if (token) {
          const user = await findUserByApiKey<{ id: string; active: number; role: string; api_key_hash?: string | null }>(db, token);
          if (user) {
            if (!user.active) {
              safeSend({ type: 'auth.error', message: 'Account deactivated' });
              return;
            }
            authValid = true;
            clientId = user.id;
            clientRole = user.role === 'admin' ? 'admin' : 'user';
            userResolved = true;
          }
        }
        if (authValid) {
          authenticated = true;
          clients.set(socket, { sessionKey: 'main', clientId, role: clientRole });
          safeSend({ type: 'auth.ok' });
          log.info({ clientId, clientRole }, 'WebChat client authenticated');
        } else {
          safeSend({ type: 'auth.error', message: 'Invalid token' });
        }
        return;
      }

      // Not authenticated and not an auth message
      if (!authenticated) {
        safeSend({ type: 'error', message: 'Not authenticated. Send { type: "auth", token: "..." }' });
        return;
      }

      await withTraceIdAsync(async () => {
      const requestId = getTraceId()!;

      try {
        switch (msg.type) {
          // ── Chat message ─────────────────────
          case 'chat.send': {
            // Rate limit: max 30 chat messages per minute per connection
            const now = Date.now();
            while (chatTimestamps.length > 0 && chatTimestamps[0] < now - CHAT_RATE_WINDOW) {
              chatTimestamps.shift();
            }
            if (chatTimestamps.length >= CHAT_RATE_LIMIT) {
              safeSend({ type: 'error', message: 'Rate limit exceeded — max 30 messages per minute' });
              return;
            }
            chatTimestamps.push(now);

            const sessionKey = (msg.sessionKey as string) || 'main';
            if (typeof sessionKey !== 'string' || !isValidSessionKey(sessionKey)) {
              safeSend({ type: 'error', message: 'Invalid session key' });
              return;
            }

            // The session is namespaced by the connected client's identity so
            // two users never share a conversation (#178). This scoped key also
            // drives broadcast routing so typing/stream events stay within the
            // owning client's connections.
            const scopedKey = `${clientId}:${sessionKey}`;

            // Bind this connection to the first sessionKey it uses
            if (!boundSessionKey) {
              boundSessionKey = sessionKey;
            } else if (boundSessionKey !== sessionKey) {
              safeSend({ type: 'error', message: 'Session key mismatch — reconnect to switch sessions' });
              return;
            }
            // Always refresh the broadcast-routing key from the LIVE clientId so
            // it can't go stale (e.g. after a mid-connection API-key re-auth that
            // upgrades the client identity).
            clients.set(socket, { sessionKey: scopedKey, clientId, role: clientRole });
            const rawText = typeof msg.text === 'string' ? msg.text.trim() : '';
            if (!rawText) {
              safeSend({ type: 'error', message: 'Empty message' });
              return;
            }
            if (rawText.length > 100_000) {
              safeSend({ type: 'error', message: 'Message too long (max 100KB)' });
              return;
            }

            // Input sanitization & prompt injection detection
            let text = sanitizeInput(rawText);
            const injection = detectPromptInjection(text);
            if (injection.suspicious) {
              log.warn({ patterns: injection.patterns, severity: injection.maxSeverity, requestId }, 'Prompt injection patterns detected (webchat)');
              if (injection.maxSeverity === 'block') {
                socket.send(JSON.stringify({ type: 'error', error: 'Message rejected: suspicious input pattern detected' }));
                return;
              }
              text = prefixInjectionWarning(text, injection.patterns);
            }

            // Extract images if provided
            const rawImages = Array.isArray(msg.images) ? msg.images as Array<{ data?: string; mimeType?: string; filename?: string }> : [];
            const images = rawImages
              .filter((img) => typeof img.data === 'string' && typeof img.mimeType === 'string')
              .map((img) => ({ data: img.data!, mimeType: img.mimeType!, filename: img.filename }));

            // Generate smart previews for uploaded files
            let fullText = text;
            const rawFiles = Array.isArray(msg.files) ? msg.files as Array<{ path?: string; name?: string }> : [];
            if (rawFiles.length > 0) {
              const workspace = config.agent.workspace;
              const previews: string[] = [];
              for (const f of rawFiles) {
                if (typeof f.path !== 'string' || f.path.includes('..') || path.isAbsolute(f.path)) continue;
                const resolved = path.join(workspace, f.path);
                if (!fs.existsSync(resolved)) {
                  previews.push(`[Document "${f.name || 'file'}" — file not found]`);
                  continue;
                }
                try {
                  const { generateFilePreview } = await import('../media/file-preview.js');
                  previews.push(await generateFilePreview(resolved, f.name || path.basename(f.path), f.path));
                } catch {
                  previews.push(`[Document "${f.name || 'file'}" at ${f.path}]`);
                }
              }
              if (previews.length > 0) {
                fullText = `${previews.join('\n\n')}\n\n${text}`;
              }
            }

            const inbound: InboundMessage = {
              text: fullText,
              channel: 'web',
              chatId: webChatId(clientId, sessionKey),
              chatType: 'private',
              userId: clientId,
              senderName: 'User',
              ...(images.length > 0 ? { images } : {}),
            };

            const runId = crypto.randomUUID().slice(0, 8);
            const abort = new AbortController();
            activeRuns.set(runId, abort);
            safeSend({ type: 'chat.ack', runId, requestId });

            // Broadcast typing only to THIS client's connections on the
            // scoped session — never to another user sharing a sessionKey name.
            broadcastToWeb({ type: 'chat.typing', sessionKey, requestId }, scopedKey);

            try {
              const showThinking = config.agent?.thinking?.showThinking?.web ?? true;
              // Serialize per SCOPED session (#178): two different users sharing
              // a sessionKey name (e.g. 'main') must not queue behind each other.
              const result = await queue.enqueue(scopedKey, () =>
                runner(inbound, {
                  signal: abort.signal,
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
                }),
              );

              safeSend({
                type: 'chat.done',
                runId,
                sessionKey,
                text: result.text || '',
                usage: result.usage,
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
                message: errMsg,
                requestId,
              });
            } finally {
              activeRuns.delete(runId);
            }
            break;
          }

          // ── Stop an in-flight run (#181) ─────
          case 'chat.stop': {
            const stopId = typeof msg.runId === 'string' ? msg.runId : undefined;
            let stopped = 0;
            if (stopId) {
              const ac = activeRuns.get(stopId);
              if (ac) { ac.abort(); stopped = 1; }
            } else {
              // No runId → stop everything in flight on this connection.
              for (const ac of activeRuns.values()) { ac.abort(); stopped++; }
            }
            safeSend({ type: 'chat.stopped', runId: stopId, stopped, requestId });
            break;
          }

          // ── Chat history ─────────────────────
          case 'chat.history': {
            const sessionKey = (msg.sessionKey as string) || 'main';
            const sessionId = msg.sessionId as string | undefined;
            // Keyed lookups (indexed) — by ID first, then by the user-scoped
            // chatId. The previous 500-session scan missed sessions past the cap
            // and returned empty history for them (#186).
            let session = sessionId
              ? await sessionRepo.getById(sessionId, tenantId)
              : await sessionRepo.findByChat(tenantId, 'web', webChatId(clientId, sessionKey));
            // Also try matching by session ID passed as sessionKey
            if (!session) {
              session = await sessionRepo.getById(sessionKey, tenantId);
            }
            // Restrict to web sessions (the old code filtered channel === 'web').
            if (session && session.channel !== 'web') session = undefined;
            // Ownership check: only return a session this client actually owns.
            // Applied uniformly so a missing session and a forbidden session are
            // indistinguishable (no existence oracle), and null-owner sessions
            // are scoped by chatId namespace rather than treated as public.
            if (!session || !ownsWebSession(session, clientId, clientRole)) {
              safeSend({ type: 'chat.history.result', sessionKey, messages: [], requestId });
              break;
            }
            const limit = (msg.limit as number) || 50;
            const rows = await messageRepo.listBySession(session.id);
            // Display projection: tool-result rows and empty assistant tool_use
            // rows are part of the model's context (persisted for replay/
            // compaction, #184) but are not chat bubbles — skip them so reloaded
            // history matches what was shown live (tool calls appear as chips,
            // not raw envelopes).
            const visible = rows.filter((m) =>
              m.role !== 'tool' && !(m.role === 'assistant' && typeof m.content === 'string' && !m.content.trim()),
            );
            const messages = visible.slice(-limit).map((m) => ({
              role: m.role,
              content: m.content?.slice(0, 5000),
              metadata: m.metadata ?? undefined,
            }));
            safeSend({ type: 'chat.history.result', sessionKey, sessionId: session.id, messages, requestId });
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
            const titleMap = new Map<string, string>();
            if (sIds.length > 0) {
              const placeholders = sIds.map(() => '?').join(',');
              const titleRows = await db.query<{ session_id: string; content: string }>(
                `SELECT m.session_id, m.content FROM messages m
                 INNER JOIN (
                   SELECT session_id, MIN(id) as min_id FROM messages
                   WHERE session_id IN (${placeholders}) AND role = 'user'
                   GROUP BY session_id
                 ) first ON m.id = first.min_id`,
                sIds,
              );
              for (const row of titleRows) {
                const text = row.content.slice(0, 80).replace(/\n/g, ' ');
                titleMap.set(row.session_id, text.length < row.content.length ? text + '...' : text);
              }
            }

            const list = webSessions
              .sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''))
              .map((s) => {
                const chatKey = s.chat_id ? sessionKeyFromWebChatId(s.chat_id) : s.id;
                const metadata = JSON.parse(s.metadata || '{}');
                const title = metadata.title || titleMap.get(s.id) || '';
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
        safeSend({ type: 'error', message: 'Internal server error', requestId });
      }
      }); // withTraceIdAsync
    });

    // ── Cleanup ──────────────────────────────────
    socket.on('close', () => {
      clearInterval(keepalive);
      clients.delete(socket);
      // Cancel any in-flight runs so a disconnect doesn't keep burning tokens (#181).
      for (const ac of activeRuns.values()) ac.abort();
      activeRuns.clear();
      log.debug({ clientId }, 'WebChat client disconnected');
    });

    socket.on('error', (err: Error) => {
      log.debug({ err: err.message, clientId }, 'WebSocket error');
      clients.delete(socket);
    });

    // ── Initial greeting ─────────────────────────
    if (authenticated) {
      clients.set(socket, { sessionKey: 'main', clientId, role: clientRole });
      safeSend({ type: 'auth.ok' });
    } else {
      safeSend({ type: 'auth.required' });
    }
  });

  log.info('WebChat WebSocket plugin registered on /ws');
};
