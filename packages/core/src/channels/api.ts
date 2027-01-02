/**
 * REST API channel for programmatic chat access.
 *
 * POST /api/v1/chat       — send a message and receive a streaming SSE response
 * POST /api/v1/chat/sync  — send a message and receive a blocking JSON response
 *
 * Both endpoints require authentication via Bearer token in the Authorization header.
 */

import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import type { InboundMessage, ChatRequest, ChatResponse, MediaAttachment, AgentCallbacks, AgentResult, GatewayConfig } from '@agw/types';
import type { AuthUser } from '../auth/middleware.js';
import type { AgentRunner } from './types.js';
import { createModuleLogger, withTraceIdAsync, getTraceId } from '../observability/logger.js';
import { sanitizeInput, detectPromptInjection, prefixInjectionWarning, INPUT_MAX_LENGTH } from '@agw/security';
import { AgentQueue } from '../queue/index.js';
import { API_MODEL_MAX_LENGTH, defaultApiChatId, resolveApiChatId } from './session-key.js';
import { forcedModel, isStopCommand, MODEL_CHOICE_MANAGED_TEXT, NOTHING_TO_STOP_TEXT, roleMayChooseModel, STOP_REQUESTED_TEXT } from '@agw/agent-core';
import { ActiveTurns, TurnCancellation } from './active-turns.js';

const log = createModuleLogger('system');
const apiQueue = new AgentQueue();

// ─── Per-user rate limiter ───────────────────────────────────

const RATE_LIMIT_WINDOW_MS = 60_000;    // 1 minute
const RATE_LIMIT_MAX_REQUESTS = 30;     // per user per window
const RATE_LIMIT_CLEANUP_INTERVAL_MS = 5 * 60_000; // 5 minutes

interface RateLimitEntry {
  count: number;
  windowStart: number;
}

const rateLimitMap = new Map<string, RateLimitEntry>();

// Periodically clean up stale entries
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitMap) {
    if (now - entry.windowStart > RATE_LIMIT_WINDOW_MS * 2) {
      rateLimitMap.delete(key);
    }
  }
}, RATE_LIMIT_CLEANUP_INTERVAL_MS);
// Allow process to exit without waiting for the timer
if (cleanupTimer.unref) cleanupTimer.unref();

function checkRateLimit(userId: string, ip: string): { allowed: boolean; retryAfterMs: number } {
  const key = userId !== 'anonymous' ? `user:${userId}` : `ip:${ip}`;
  const now = Date.now();
  const entry = rateLimitMap.get(key);

  if (!entry || now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
    // Start a new window
    rateLimitMap.set(key, { count: 1, windowStart: now });
    return { allowed: true, retryAfterMs: 0 };
  }

  entry.count++;
  if (entry.count > RATE_LIMIT_MAX_REQUESTS) {
    const retryAfterMs = RATE_LIMIT_WINDOW_MS - (now - entry.windowStart);
    return { allowed: false, retryAfterMs };
  }

  return { allowed: true, retryAfterMs: 0 };
}

// ─── Request / response schemas (Fastify JSON Schema) ───────

const chatBodySchema = {
  type: 'object' as const,
  required: ['message'],
  properties: {
    message: { type: 'string' as const, minLength: 1, maxLength: INPUT_MAX_LENGTH * 2 },
    sessionId: { type: 'string' as const, minLength: 1, maxLength: 200 },
    model: { type: 'string' as const, minLength: 1, maxLength: API_MODEL_MAX_LENGTH },
  },
};

/** Body fields that must arrive as strings (schema validation would coerce numbers and arrays). */
const STRING_BODY_FIELDS = ['message', 'sessionId', 'model'] as const;

/**
 * Attachments as returned to API clients. The conversation scope an attachment
 * was bound to is internal (it authorizes channel delivery) and is left out.
 */
export function apiMedia(media: MediaAttachment[]): MediaAttachment[] {
  return media.map(({ scopeKey: _scope, ...rest }) => rest);
}

// ─── Plugin ─────────────────────────────────────────────────

export interface ChatApiOptions {
  runner: AgentRunner;
  /** Tenant the agent runner serves. Accounts of any other tenant are refused. */
  tenantId: string;
  /**
   * Whether the credential that authenticated a request is still valid (same
   * account, tenant and key, account active). Checked again when a queued
   * request reaches the front. Without it, every request is refused.
   */
  isCredentialCurrent?: (user: AuthUser) => Promise<boolean>;
  /**
   * Whether a model a request names can be used now (configured and its
   * provider reachable). Without it, requests naming a model are refused.
   */
  isModelAvailable?: (model: string) => Promise<boolean>;
  /**
   * Why this account may not name `model` (see `modelChoiceRefusal`), with
   * its current role, or null. Checked when the request reaches the front of
   * its conversation's queue (so it keeps its place), before a stream opens or
   * the agent runs. Without it, requests naming a model are refused.
   */
  checkModelChoice?: (user: AuthUser, model: string) => Promise<Refusal | null>;
  /** Running replies shared with other channels, so a typed /stop reaches them. */
  activeTurns?: ActiveTurns;
}

/** A request that passed the checks that need no waiting, ready to queue. */
interface ApiTurn {
  inbound: InboundMessage;
  /** A standalone typed /stop: stops the conversation's running reply instead of queueing. */
  stop: boolean;
  /** Conversation key, echoed to the client as `sessionId`. */
  chatId: string;
  requestId: string;
  user: AuthUser;
}

/** Reply to a request naming a model the workspace's model choice setting does not let this account choose. */
const MODEL_CHOICE_REFUSAL: Refusal = { status: 403, error: MODEL_CHOICE_MANAGED_TEXT };
/** Reply to a request naming a model other than the administrator's fixed one. */
const MODEL_FIXED_REFUSAL: Refusal = { status: 400, error: 'The administrator has fixed the model; a different one cannot be requested' };

/**
 * Why an account with `role` may not name `model` in a request: a different
 * model than the administrator's fixed one (naming that one is fine), or a
 * role the model choice setting does not allow. Null when it may.
 */
export function modelChoiceRefusal(config: GatewayConfig, role: string | undefined, model: string): Refusal | null {
  const forced = forcedModel(config);
  if (forced) return model === forced ? null : MODEL_FIXED_REFUSAL;
  return roleMayChooseModel(config, role) ? null : MODEL_CHOICE_REFUSAL;
}

/** Why this request may not name its model, or null (also when it names none). */
async function checkModelChoice(turn: ApiTurn, opts: ChatApiOptions): Promise<Refusal | null> {
  const model = turn.inbound.requestedModel;
  if (!model) return null;
  return opts.checkModelChoice ? opts.checkModelChoice(turn.user, model) : MODEL_CHOICE_REFUSAL;
}

/** Why a queued request was refused when it reached the front. */
export interface Refusal {
  status: number;
  error: string;
}

/** The client disconnected while its request waited in the queue. */
const CLIENT_GONE: Refusal = { status: 499, error: 'Client closed request' };

function refuse(reply: FastifyReply, status: number, error: string): null {
  reply.code(status).send({ error, statusCode: status });
  return null;
}

/** The message text as it will run, or an error. Refused rather than cut, like web chat. */
function cleanMessage(raw: string): { text: string } | { error: string } {
  const tooLong = `Message too long (max ${INPUT_MAX_LENGTH.toLocaleString('en-US')} characters)`;
  // The raw bound keeps cleanup cheap; the final bound applies after it (normalization can lengthen text).
  if (raw.length > INPUT_MAX_LENGTH * 2) return { error: tooLong };
  const text = sanitizeInput(raw, Number.MAX_SAFE_INTEGER).trim();
  if (text.length > INPUT_MAX_LENGTH) return { error: tooLong };
  if (!text) return { error: 'Empty message' };
  return { text };
}

/**
 * Checks that need no waiting: rate limit, conversation key, message text and
 * screening. Sends the error reply and returns null when the request is refused.
 */
function prepareApiTurn(request: FastifyRequest, reply: FastifyReply, mode: 'sse' | 'sync'): ApiTurn | null {
  const body = request.body as ChatRequest;
  const user = request.user!;
  const requestId = getTraceId()!;

  const rateCheck = checkRateLimit(user.id, request.ip);
  if (!rateCheck.allowed) {
    log.warn({ userId: user.id, ip: request.ip, requestId, mode }, 'Chat rate limit exceeded');
    reply.code(429).send({ error: 'Too many requests. Please try again later.', retryAfterMs: rateCheck.retryAfterMs, statusCode: 429 });
    return null;
  }

  const chatId = resolveApiChatId(user.id, body.sessionId);
  if (!chatId) return refuse(reply, 400, 'Invalid sessionId: use a key of letters, digits, "_", "-" or "." (up to 64 characters)');
  const model = body.model?.trim();
  if (model === '') return refuse(reply, 400, 'Model not available');

  const cleaned = cleanMessage(body.message);
  if ('error' in cleaned) return refuse(reply, 400, cleaned.error);
  let text = cleaned.text;
  const injection = detectPromptInjection(text);
  if (injection.suspicious) {
    log.warn({ patterns: injection.patterns, severity: injection.maxSeverity, requestId, mode }, 'Prompt injection patterns detected (api)');
    if (injection.maxSeverity === 'block') return refuse(reply, 400, 'Message rejected: suspicious input pattern detected');
    text = prefixInjectionWarning(text, injection.patterns);
  }

  log.info({ requestId, userId: user.id, len: text.length, mode, keyed: chatId !== defaultApiChatId(user.id), model }, 'REST chat');
  return {
    stop: isStopCommand(text),
    inbound: {
      text, channel: 'api', chatId, chatType: 'private', userId: user.id,
      senderName: user.name || 'API User',
      ...(model ? { requestedModel: model } : {}),
    },
    chatId,
    requestId,
    user,
  };
}

/**
 * Checks made when the request reaches the front of its conversation's queue,
 * so a revoked key or a model that became unavailable while it waited never runs.
 */
async function admitQueuedTurn(turn: ApiTurn, opts: ChatApiOptions): Promise<Refusal | null> {
  if (!opts.isCredentialCurrent || !(await opts.isCredentialCurrent(turn.user))) {
    log.warn({ requestId: turn.requestId, userId: turn.user.id, category: 'security' }, 'Queued REST chat refused: credential no longer valid');
    return { status: 401, error: 'Unauthorized' };
  }
  const model = turn.inbound.requestedModel;
  if (model) {
    // The setting or the account's role may have changed while it waited.
    const choice = await checkModelChoice(turn, opts);
    if (choice) return choice;
    if (!(opts.isModelAvailable && await opts.isModelAvailable(model))) return { status: 400, error: 'Model not available' };
  }
  return null;
}

/**
 * Queue a turn on its conversation and run it once admitted. `onAdmitted` runs
 * just before the agent starts (the stream opens there); false skips the turn. Requests on the same
 * conversation keep their order because every check that waits runs in the queue.
 */
function runQueued(
  turn: ApiTurn,
  opts: ChatApiOptions & { activeTurns: ActiveTurns },
  cancel: TurnCancellation,
  callbacks: AgentCallbacks,
  onAdmitted?: () => boolean,
): Promise<{ refusal: Refusal } | { result: AgentResult }> {
  return apiQueue.enqueue(turn.chatId, async () => {
    const refusal = await admitQueuedTurn(turn, opts);
    if (refusal) return { refusal };
    if (cancel.signal.aborted || (onAdmitted && !onAdmitted())) return { refusal: CLIENT_GONE };
    const active = opts.activeTurns.start({ channel: 'api', chatId: turn.chatId, actorId: turn.user.id }, cancel);
    try {
      return { result: await opts.runner(turn.inbound, { ...callbacks, signal: cancel.signal, closeCancellation: () => cancel.close() }) };
    } finally {
      active.release();
    }
  });
}

/**
 * Signal the caller's running reply in this conversation (typed /stop). The
 * credential is checked again first, as the request may have been
 * authenticated before its key was revoked. Returns the reply text, or a refusal.
 */
async function stopRunning(turn: ApiTurn, opts: ChatApiOptions, activeTurns: ActiveTurns): Promise<{ text: string } | { refusal: Refusal }> {
  if (!opts.isCredentialCurrent || !(await opts.isCredentialCurrent(turn.user))) {
    log.warn({ requestId: turn.requestId, userId: turn.user.id, category: 'security' }, 'REST chat stop refused: credential no longer valid');
    return { refusal: { status: 401, error: 'Unauthorized' } };
  }
  const outcome = activeTurns.stop('api', turn.chatId, turn.user.id);
  log.info({ requestId: turn.requestId, userId: turn.user.id, outcome }, 'REST chat stop');
  return { text: outcome === 'stopping' ? STOP_REQUESTED_TEXT : NOTHING_TO_STOP_TEXT };
}

/**
 * Stop the turn when the response closes before it was ended (the client went
 * away), including a connection already gone when this is called. Reading the
 * whole request body is not a disconnect. Returns the listener's remover.
 */
function stopOnDisconnect(reply: FastifyReply, cancel: TurnCancellation): () => void {
  const onClose = () => { if (!reply.raw.writableEnded) cancel.stop(); };
  reply.raw.on('close', onClose);
  if (reply.raw.destroyed || reply.raw.socket?.destroyed) onClose();
  return () => { reply.raw.off('close', onClose); };
}

/** Fields shared by the sync reply and the stream's done event. */
function replyFields(turn: ApiTurn, result: AgentResult) {
  return {
    sessionId: turn.chatId,
    ...(result.model ? { model: result.model } : {}),
    ...(result.aborted ? { aborted: true } : {}),
    ...(result.media && result.media.length > 0 ? { media: apiMedia(result.media) } : {}),
  };
}

/**
 * Register REST chat endpoints.
 */
export const registerChatRoutes: FastifyPluginAsync<ChatApiOptions> = async (app, opts) => {
  const { tenantId } = opts;
  const activeTurns = opts.activeTurns ?? new ActiveTurns();
  const runOpts = { ...opts, activeTurns };

  // Reject non-string fields before schema validation can coerce them (123 → "123").
  app.addHook('preValidation', async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    const wrong = STRING_BODY_FIELDS.find((f) => body && body[f] !== undefined && typeof body[f] !== 'string');
    if (wrong) return reply.code(400).send({ error: `${wrong} must be a string`, statusCode: 400 });
  });

  // The runner serves one tenant: refuse anyone it can't attribute to it
  // before any chat work or rate-limit accounting happens.
  app.addHook('preHandler', async (request, reply) => {
    if (!request.user) return reply.code(401).send({ error: 'Unauthorized', statusCode: 401 });
    if (request.user.tenantId !== tenantId) return reply.code(403).send({ error: 'Forbidden', statusCode: 403 });
  });

  // ── POST /api/v1/chat — SSE streaming ──────────────────
  app.post(
    '/api/v1/chat',
    { schema: { body: chatBodySchema } },
    async (request: FastifyRequest, reply: FastifyReply) => withTraceIdAsync(async () => {
      const turn = prepareApiTurn(request, reply, 'sse');
      if (!turn) return reply;
      const { requestId } = turn;

      // The client going away stops the turn (queued: it never runs; running: it is cancelled).
      const cancel = new TurnCancellation();
      const stopWatching = stopOnDisconnect(reply, cancel);
      let streaming = false;
      const sendSSE = (event: string, data: unknown): void => {
        if (reply.raw.writableEnded || reply.raw.destroyed) return;
        try { reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* client disconnected */ }
      };
      const openStream = (): boolean => {
        if (cancel.signal.aborted) return false;
        reply.hijack();
        reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Request-Id': requestId });
        streaming = true;
        return true;
      };

      try {
        if (turn.stop) {
          const stop = await stopRunning(turn, opts, activeTurns);
          if ('refusal' in stop) return reply.code(stop.refusal.status).send({ error: stop.refusal.error, statusCode: stop.refusal.status });
          if (openStream()) sendSSE('done', { text: stop.text, sessionId: turn.chatId, usage: { inputTokens: 0, outputTokens: 0 }, requestId });
          return reply;
        }
        const outcome = await runQueued(turn, runOpts, cancel, {
          onDelta: (delta: string) => sendSSE('delta', { text: delta, requestId }),
          onToolStart: (name: string, args: Record<string, unknown>) => sendSSE('tool_start', { name, args: Object.keys(args || {}), requestId }),
          onToolEnd: (name: string, resultPreview: string) => sendSSE('tool_end', { name, preview: (resultPreview || '').slice(0, 200), requestId }),
        }, openStream);
        if ('refusal' in outcome) return reply.code(outcome.refusal.status).send({ error: outcome.refusal.error, statusCode: outcome.refusal.status });
        const { result } = outcome;
        sendSSE('done', { text: result.text || '', ...replyFields(turn, result), usage: result.usage, requestId });
      } catch (e: unknown) {
        log.error({ err: e instanceof Error ? e.message : String(e), requestId }, 'REST chat SSE error');
        if (!streaming) return reply.code(500).send({ error: 'Internal server error', statusCode: 500 });
        sendSSE('error', { message: 'Internal server error', requestId });
      } finally {
        stopWatching();
        if (streaming && !reply.raw.destroyed) {
          try { reply.raw.end(); } catch { /* ignore */ }
        }
      }
      return reply;
    }),
  );

  // ── POST /api/v1/chat/sync — blocking JSON response ───
  app.post(
    '/api/v1/chat/sync',
    { schema: { body: chatBodySchema } },
    async (request: FastifyRequest, reply: FastifyReply) => withTraceIdAsync(async () => {
      const turn = prepareApiTurn(request, reply, 'sync');
      if (!turn) return reply;
      if (turn.stop) {
        const stop = await stopRunning(turn, opts, activeTurns);
        if ('refusal' in stop) return reply.code(stop.refusal.status).send({ error: stop.refusal.error, statusCode: stop.refusal.status });
        const response: ChatResponse = { text: stop.text, sessionId: turn.chatId, usage: { inputTokens: 0, outputTokens: 0 } };
        return reply.send(response);
      }

      const cancel = new TurnCancellation();
      const stopWatching = stopOnDisconnect(reply, cancel);
      try {
        const outcome = await runQueued(turn, runOpts, cancel, {});
        if ('refusal' in outcome) return reply.code(outcome.refusal.status).send({ error: outcome.refusal.error, statusCode: outcome.refusal.status });
        const { result } = outcome;
        const response: ChatResponse = {
          text: result.text || null,
          ...replyFields(turn, result),
          usage: result.usage || { inputTokens: 0, outputTokens: 0 },
        };
        return reply.send(response);
      } catch (e: unknown) {
        log.error({ err: e instanceof Error ? e.message : String(e), requestId: turn.requestId }, 'REST chat sync error');
        return reply.code(500).send({ error: 'Internal server error', statusCode: 500 });
      } finally {
        stopWatching();
      }
    }),
  );
};
