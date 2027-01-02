/**
 * REST API channel for programmatic chat access.
 *
 * POST /api/v1/chat       — send a message and receive a streaming SSE response
 * POST /api/v1/chat/sync  — send a message and receive a blocking JSON response
 *
 * Both endpoints require authentication via Bearer token in the Authorization header.
 */

import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import type { InboundMessage, ChatRequest, ChatResponse, MediaAttachment } from '@agw/types';
import type { AgentRunner } from './types.js';
import { createModuleLogger, withTraceIdAsync, getTraceId } from '../observability/logger.js';
import { sanitizeInput, detectPromptInjection, prefixInjectionWarning } from '@agw/security';
import { AgentQueue } from '../queue/index.js';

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
    message: { type: 'string' as const, minLength: 1, maxLength: 100_000 },
    sessionId: { type: 'string' as const },
    model: { type: 'string' as const },
  },
};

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
}

/**
 * Register REST chat endpoints.
 */
export const registerChatRoutes: FastifyPluginAsync<ChatApiOptions> = async (app, opts) => {
  const { runner, tenantId } = opts;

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
      const body = request.body as ChatRequest;
      const userId = request.user?.id || 'anonymous';
      const requestId = getTraceId()!;

      // Per-user rate limiting
      const rateCheck = checkRateLimit(userId, request.ip);
      if (!rateCheck.allowed) {
        log.warn({ userId, ip: request.ip, requestId }, 'Chat rate limit exceeded');
        return reply.code(429).send({
          error: 'Too many requests. Please try again later.',
          retryAfterMs: rateCheck.retryAfterMs,
          statusCode: 429,
        });
      }

      // Input sanitization & prompt injection detection
      let sanitizedText = sanitizeInput(body.message.trim());
      const injection = detectPromptInjection(sanitizedText);
      if (injection.suspicious) {
        log.warn({ patterns: injection.patterns, severity: injection.maxSeverity, requestId }, 'Prompt injection patterns detected (api SSE)');
        if (injection.maxSeverity === 'block') {
          reply.code(400).send({ error: 'Message rejected: suspicious input pattern detected' });
          return;
        }
        sanitizedText = prefixInjectionWarning(sanitizedText, injection.patterns);
      }

      const inbound: InboundMessage = {
        text: sanitizedText,
        channel: 'api',
        chatId: `api:${userId}`,
        chatType: 'private',
        userId,
        senderName: request.user?.name || 'API User',
      };

      if (!inbound.text) {
        return reply.code(400).send({ error: 'Empty message', statusCode: 400 });
      }

      log.info({ requestId, userId: inbound.userId, len: inbound.text.length }, 'REST chat (SSE)');

      // Set SSE headers
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Request-Id': requestId,
      });

      function sendSSE(event: string, data: unknown): void {
        try {
          reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch {
          /* client disconnected */
        }
      }

      let aborted = false;
      request.raw.on('close', () => {
        aborted = true;
      });

      try {
        const result = await apiQueue.enqueue(String(inbound.chatId), () => runner(inbound, {
          onDelta: (delta: string) => {
            if (!aborted) {
              sendSSE('delta', { text: delta, requestId });
            }
          },
          onToolStart: (name: string, args: Record<string, unknown>) => {
            if (!aborted) {
              sendSSE('tool_start', { name, args: Object.keys(args || {}), requestId });
            }
          },
          onToolEnd: (name: string, resultPreview: string) => {
            if (!aborted) {
              sendSSE('tool_end', { name, preview: (resultPreview || '').slice(0, 200), requestId });
            }
          },
        }));

        if (!aborted) {
          sendSSE('done', {
            text: result.text || '',
            usage: result.usage,
            ...(result.media && result.media.length > 0 ? { media: apiMedia(result.media) } : {}),
            requestId,
          });
        }
      } catch (e: unknown) {
        const errMsg = e instanceof Error ? e.message : String(e);
        log.error({ err: errMsg, requestId }, 'REST chat SSE error');
        if (!aborted) {
          sendSSE('error', { message: errMsg, requestId });
        }
      } finally {
        if (!aborted) {
          try {
            reply.raw.end();
          } catch {
            /* ignore */
          }
        }
      }
    }),
  );

  // ── POST /api/v1/chat/sync — blocking JSON response ───
  app.post(
    '/api/v1/chat/sync',
    { schema: { body: chatBodySchema } },
    async (request: FastifyRequest, reply: FastifyReply) => withTraceIdAsync(async () => {
      const body = request.body as ChatRequest;
      const userId = request.user?.id || 'anonymous';
      const requestId = getTraceId()!;

      // Per-user rate limiting
      const rateSyncCheck = checkRateLimit(userId, request.ip);
      if (!rateSyncCheck.allowed) {
        log.warn({ userId, ip: request.ip, requestId }, 'Chat rate limit exceeded (sync)');
        return reply.code(429).send({
          error: 'Too many requests. Please try again later.',
          retryAfterMs: rateSyncCheck.retryAfterMs,
          statusCode: 429,
        });
      }

      // Input sanitization & prompt injection detection
      let sanitizedTextSync = sanitizeInput(body.message.trim());
      const injectionSync = detectPromptInjection(sanitizedTextSync);
      if (injectionSync.suspicious) {
        log.warn({ patterns: injectionSync.patterns, severity: injectionSync.maxSeverity, requestId }, 'Prompt injection patterns detected (api sync)');
        if (injectionSync.maxSeverity === 'block') {
          return reply.code(400).send({ error: 'Message rejected: suspicious input pattern detected' });
        }
        sanitizedTextSync = prefixInjectionWarning(sanitizedTextSync, injectionSync.patterns);
      }

      const inbound: InboundMessage = {
        text: sanitizedTextSync,
        channel: 'api',
        chatId: `api:${userId}`,
        chatType: 'private',
        userId,
        senderName: request.user?.name || 'API User',
      };

      if (!inbound.text) {
        return reply.code(400).send({ error: 'Empty message', statusCode: 400 });
      }

      log.info({ requestId, userId: inbound.userId, len: inbound.text.length }, 'REST chat (sync)');

      try {
        const result = await apiQueue.enqueue(String(inbound.chatId), () => runner(inbound));

        const response: ChatResponse = {
          text: result.text || null,
          sessionId: `api:${userId}`,
          usage: result.usage || { inputTokens: 0, outputTokens: 0 },
          ...(result.media && result.media.length > 0 ? { media: apiMedia(result.media) } : {}),
        };

        return reply.send(response);
      } catch (e: unknown) {
        const errMsg = e instanceof Error ? e.message : String(e);
        log.error({ err: errMsg, requestId }, 'REST chat sync error');
        return reply.code(500).send({ error: 'Internal server error', statusCode: 500 });
      }
    }),
  );
};
