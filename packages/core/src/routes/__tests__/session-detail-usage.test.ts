import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { SessionRepository } from '../../db/repositories/session.js';
import { UsageRepository } from '../../db/repositories/usage.js';
import { registerSessionRoutes } from '../sessions.js';

const TENANT_ID = 'test-tenant';
const SESSION_ID = 'sess-mixed-usage';
const CHAT_COST = 0.0125;
const IMAGE_COST = 0.04;

let app: FastifyInstance;
let db: TestDb;

beforeAll(async () => {
  db = createTestDb();
  await new SessionRepository(db as never).create({ id: SESSION_ID, tenantId: TENANT_ID, channel: 'web' });
  const usage = new UsageRepository(db as never);
  await usage.record({
    tenantId: TENANT_ID, sessionId: SESSION_ID, model: 'claude-sonnet-4-6', provider: 'anthropic',
    inputTokens: 1200, outputTokens: 300, costUsd: CHAT_COST, createdAt: '2027-01-01T10:00:00.000Z',
  });
  await usage.record({
    tenantId: TENANT_ID, sessionId: SESSION_ID, model: 'gpt-image-2.6-flare', provider: 'openai:image',
    inputTokens: 40, outputTokens: 0, costUsd: IMAGE_COST, operation: 'image', createdAt: '2027-01-01T10:00:05.000Z',
  });

  app = Fastify();
  app.decorateRequest('ctx', null);
  app.addHook('preHandler', async (request) => {
    (request as any).ctx = { db };
    (request as any).tenantId = TENANT_ID;
    (request as any).user = { id: 'admin-1', role: 'admin' };
  });
  await app.register(registerSessionRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  db.close();
});

describe('GET /api/v1/sessions/:id usage records', () => {
  it('returns the operation of each usage row so image calls can be labelled', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/sessions/${SESSION_ID}` });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.usageRecords.map((r: { operation: string; model: string }) => [r.operation, r.model])).toEqual([
      ['chat', 'claude-sonnet-4-6'],
      ['image', 'gpt-image-2.6-flare'],
    ]);
  });

  it('includes image cost in the session total', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/sessions/${SESSION_ID}` });

    expect(res.json().session.cost_usd).toBeCloseTo(CHAT_COST + IMAGE_COST, 10);
  });
});
