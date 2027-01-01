import type { FastifyPluginAsync } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { SessionRepository } from '../db/repositories/session.js';
import { MessageRepository } from '../db/repositories/message.js';
import { ToolCallRepository } from '../db/repositories/tool-call.js';
import { UsageRepository } from '../db/repositories/usage.js';
import { invalidateSessionNotes, loadSessionMemoryState, withSessionExtraction } from '../agent/session-memory.js';
import { getDb, getTenantId, assertSessionAccess, getConfig } from './utils.js';
import type { ProgressBus } from '@agw/tool-platform';
import { SESSION_LIST_DEFAULT, SESSION_LIST_MAX } from '../constants.js';

interface SessionRoutesOptions {
  /**
   * Optional progress bus — when provided, deleting a session also
   * clears its bucket from the bus so per-session subscriber slots
   * and history events don't outlive the session itself.
   */
  progressBus?: ProgressBus;
}

export const registerSessionRoutes: FastifyPluginAsync<SessionRoutesOptions> = async (app, opts) => {
  const progressBus = opts?.progressBus;
  // GET /api/v1/sessions — list sessions for current tenant
  app.get('/api/v1/sessions', async (request) => {
    const db = getDb(request);
    const tenantId = getTenantId(request);
    const repo = new SessionRepository(db);
    const requested = Number.parseInt(String((request.query as Record<string, unknown> | undefined)?.limit ?? ''), 10);
    const limit = requested >= 1 ? Math.min(requested, SESSION_LIST_MAX) : SESSION_LIST_DEFAULT;
    // Internal/cron sessions (sub-agents, scheduled tasks) are hidden; non-admins see only their own.
    const ownerOnly = request.user?.id && request.user.role !== 'admin' ? request.user.id : undefined;
    const sessions = await repo.listByTenant(tenantId, limit, { excludeChannels: ['internal', 'cron'], userId: ownerOnly });

    // Batch-fetch first user message for all sessions (avoids N+1 query)
    const sessionIds = sessions.filter(s => s.turns > 0).map(s => s.id);
    const firstMsgMap = new Map<string, string>();
    if (sessionIds.length > 0) {
      // Get first user message per session (compatible with both SQLite and PostgreSQL)
      const placeholders = sessionIds.map(() => '?').join(',');
      const rows = await db.query<{ session_id: string; content: string }>(
        `SELECT m.session_id, m.content FROM messages m
         INNER JOIN (
           SELECT session_id, MIN(id) as min_id FROM messages
           WHERE session_id IN (${placeholders}) AND role = 'user'
           GROUP BY session_id
         ) first ON m.id = first.min_id`,
        sessionIds,
      );
      for (const row of rows) {
        firstMsgMap.set(row.session_id, row.content);
      }
    }

    // Fetch user names for display
    const userIds = [...new Set(sessions.map(s => s.user_id).filter(Boolean))] as string[];
    const userNameMap = new Map<string, string>();
    if (userIds.length > 0) {
      const placeholders = userIds.map(() => '?').join(',');
      const userRows = await db.query<{ id: string; name: string }>(
        `SELECT id, name FROM users WHERE id IN (${placeholders})`,
        userIds,
      );
      for (const row of userRows) {
        userNameMap.set(row.id, row.name);
      }
    }

    // Batch-fetch cost per session
    const usageRepo = new UsageRepository(db);
    const costMap = await usageRepo.costBySessionIds(sessionIds);

    const enriched = sessions.map((s) => {
      const metadata = JSON.parse(s.metadata || '{}');
      let title = metadata.title || '';

      if (!title && s.turns > 0) {
        const content = firstMsgMap.get(s.id);
        if (content) {
          title = content.slice(0, 80).replace(/\n/g, ' ');
          if (content.length > 80) title += '...';
        }
      }
      return {
        ...s,
        title,
        user_name: s.user_id ? userNameMap.get(s.user_id) || null : null,
        cost_usd: costMap.get(s.id) ?? 0,
      };
    });

    return { sessions: enriched };
  });

  // GET /api/v1/sessions/:id — get session with messages + usage records
  app.get('/api/v1/sessions/:id', async (request, reply) => {
    const db = getDb(request);
    const tenantId = getTenantId(request);
    const { id } = request.params as { id: string };
    const sessionRepo = new SessionRepository(db);
    const messageRepo = new MessageRepository(db);
    const usageRepo = new UsageRepository(db);

    const session = await sessionRepo.getById(id, tenantId);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    if (!assertSessionAccess(session, request, reply)) return;

    const [messages, usageRecords] = await Promise.all([
      messageRepo.listBySession(id),
      usageRepo.listBySession(id),
    ]);

    const totalCost = usageRecords.reduce((sum, r) => sum + r.cost_usd, 0);

    return { session: { ...session, cost_usd: totalCost }, messages, usageRecords };
  });

  // GET /api/v1/sessions/:id/tool-calls — get tool calls for a session
  app.get('/api/v1/sessions/:id/tool-calls', async (request, reply) => {
    const db = getDb(request);
    const tenantId = getTenantId(request);
    const { id } = request.params as { id: string };
    const sessionRepo = new SessionRepository(db);
    const toolCallRepo = new ToolCallRepository(db);

    const session = await sessionRepo.getById(id, tenantId);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    if (!assertSessionAccess(session, request, reply)) return;

    const toolCalls = await toolCallRepo.listBySession(id, 500);

    // Truncate large args/results to prevent multi-MB API responses
    const truncated = toolCalls.map(tc => ({
      ...tc,
      arguments: tc.arguments && tc.arguments.length > 2000
        ? tc.arguments.slice(0, 2000) + '...[truncated]'
        : tc.arguments,
      result: tc.result && tc.result.length > 2000
        ? tc.result.slice(0, 2000) + '...[truncated]'
        : tc.result,
    }));

    return { toolCalls: truncated };
  });

  // PATCH /api/v1/sessions/:id — update session (rename)
  app.patch('/api/v1/sessions/:id', async (request, reply) => {
    const db = getDb(request);
    const tenantId = getTenantId(request);
    const { id } = request.params as { id: string };
    const { title } = request.body as { title?: string };
    const sessionRepo = new SessionRepository(db);

    const session = await sessionRepo.getById(id, tenantId);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    if (!assertSessionAccess(session, request, reply)) return;

    if (title !== undefined) {
      // A rename is not chat activity: keep the session's place and expiry unchanged.
      await sessionRepo.mutateMetadata(id, (metadata) => { metadata.title = title.slice(0, 200); });
    }

    return { success: true };
  });

  // GET /api/v1/sessions/:id/debug-prompt?messageId=<id> — fetch recorded LLM entries for a turn by message ID
  app.get('/api/v1/sessions/:id/debug-prompt', async (request, reply) => {
    const db = getDb(request);
    const tenantId = getTenantId(request);
    const { id } = request.params as { id: string };
    const query = request.query as { messageId?: string };

    // Admin only — debug data is sensitive
    if (request.user?.role !== 'admin') {
      return reply.code(403).send({ error: 'Admin only' });
    }

    const sessionRepo = new SessionRepository(db);
    const session = await sessionRepo.getById(id, tenantId);
    if (!session) return reply.code(404).send({ error: 'Session not found' });

    const config = getConfig(request);
    const workspace = config.agent?.workspace || 'workspace';
    const debugDir = path.resolve(workspace, 'debug', 'llm-requests');

    if (!fs.existsSync(debugDir)) {
      return reply.code(404).send({ error: 'No debug logs found. Enable debug.recordPrompt in settings first.' });
    }

    const targetMessageId = query.messageId ? parseInt(query.messageId) : null;
    type DebugEntry = { sessionId: string; ts: string; turn: number; messageId?: number };

    const found: DebugEntry[] = [];
    for (let daysAgo = 0; daysAgo <= 7; daysAgo++) {
      const d = new Date(Date.now() - daysAgo * 86400000);
      const date = d.toISOString().slice(0, 10);
      const file = path.join(debugDir, `${date}.jsonl`);
      if (!fs.existsSync(file)) continue;

      const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
      for await (const line of rl) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as DebugEntry;
          if (entry.sessionId !== id) continue;
          if (targetMessageId !== null && entry.messageId !== targetMessageId) continue;
          found.push(entry);
        } catch { /* skip malformed lines */ }
      }
      if (found.length > 0) break;
    }

    if (found.length === 0) {
      return reply.code(404).send({ error: 'No debug log found for this turn. Make sure debug.recordPrompt was enabled when this session ran.' });
    }

    return { entries: found };
  });

  // DELETE /api/v1/sessions/:id/messages/:messageId — delete a specific message
  app.delete('/api/v1/sessions/:id/messages/:messageId', async (request, reply) => {
    const db = getDb(request);
    const tenantId = getTenantId(request);
    const { id, messageId } = request.params as { id: string; messageId: string };
    const sessionRepo = new SessionRepository(db);
    const messageRepo = new MessageRepository(db);

    const session = await sessionRepo.getById(id, tenantId);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    if (!assertSessionAccess(session, request, reply)) return;

    // Delete the message and any subsequent messages (to keep context clean)
    const msgId = parseInt(messageId);
    if (isNaN(msgId)) return reply.code(400).send({ error: 'Invalid message ID' });

    // Compaction rewrites history from a snapshot while holding this guard, so
    // deleting inside it keeps a rewrite from re-inserting the removed rows. A
    // rewrite also renumbers rows: if the id is gone, the request is stale.
    const workspace = getConfig(request).agent?.workspace || '';
    const deleted = await withSessionExtraction(id, async () => {
      if (!(await messageRepo.existsInSession(id, msgId))) return false;
      const saved = loadSessionMemoryState((await sessionRepo.getById(id)) ?? session);
      await messageRepo.deleteFromId(id, msgId);
      // The notes may describe the deleted rows (always assumed without a saved
      // cursor): they must not bring them back through the prompt or compaction.
      if (!saved || msgId <= saved.lastExtractedMessageId) await invalidateSessionNotes({ db, workspace, sessionId: id });
      await sessionRepo.setTurns(id, await sessionRepo.countUserTurns(id));
      return true;
    });
    if (!deleted) return reply.code(409).send({ error: 'The conversation changed. Reload it and try again.' });

    return { success: true };
  });

  // DELETE /api/v1/sessions/:id — delete session
  app.delete('/api/v1/sessions/:id', async (request, reply) => {
    const tenantId = getTenantId(request);
    const { id } = request.params as { id: string };
    const sessionRepo = new SessionRepository(getDb(request));

    const session = await sessionRepo.getById(id, tenantId);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    if (!assertSessionAccess(session, request, reply)) return;

    // Delete session and all child records
    await sessionRepo.deleteWithCascade(id);
    // Drop the per-session subscriber bucket + history events so the
    // progress bus doesn't carry stale entries forward.
    progressBus?.clearSession(id);
    return { success: true };
  });
};
