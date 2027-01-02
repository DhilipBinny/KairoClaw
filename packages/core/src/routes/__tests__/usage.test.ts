import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { GatewayConfig } from '@agw/types';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { UsageRepository } from '../../db/repositories/usage.js';
import { imageSpendGuard } from '../../image-generation/spend-guard.js';
import { IMAGE_GEN_DEFAULTS } from '../../constants.js';
import { registerUsageRoutes } from '../usage.js';

const TENANT_ID = 'test-tenant';
const OTHER_TENANT_ID = 'other-tenant';
const USER_HEADER = 'x-test-user';
const USERS: Record<string, { id: string; role: string }> = {
  owner: { id: 'user-owner', role: 'user' },
  other: { id: 'user-other', role: 'user' },
  roamer: { id: 'user-roamer', role: 'user' },
  chatty: { id: 'user-chatty', role: 'user' },
  admin: { id: 'user-admin', role: 'admin' },
};

let app: FastifyInstance;
let db: TestDb;
let config: GatewayConfig = {} as GatewayConfig;

async function addRecords(tenantId: string, userId: string, provider: string, times: number): Promise<void> {
  const repo = new UsageRepository(db as never);
  const rows = Array.from({ length: times }, () => repo.record({
    tenantId, userId, model: 'm', provider, inputTokens: 0, outputTokens: 0, costUsd: 0.01,
    operation: provider.endsWith(':image') ? 'image' : 'chat',
  }));
  await Promise.all(rows);
}

async function seed(): Promise<void> {
  await db.run('INSERT INTO tenants (id, name, slug) VALUES (?, ?, ?)', [OTHER_TENANT_ID, 'Other', 'other']);
  const addUser = 'INSERT INTO users (id, tenant_id, name, role) VALUES (?, ?, ?, ?)';
  await Promise.all(Object.values(USERS).map((u) => db.run(addUser, [u.id, TENANT_ID, u.id, u.role])));
  await addRecords(TENANT_ID, USERS.owner!.id, 'openai:image', 2);
  await addRecords(TENANT_ID, USERS.other!.id, 'openai:image', 3);
  await addRecords(TENANT_ID, USERS.roamer!.id, 'gemini:image', 1);
  await addRecords(OTHER_TENANT_ID, USERS.roamer!.id, 'openai:image', 4);
  await addRecords(TENANT_ID, USERS.chatty!.id, 'openai', 5);
  await addRecords(TENANT_ID, USERS.admin!.id, 'openai:image', 1);
}

async function myUsage(user?: string, days = 30): Promise<Record<string, unknown>> {
  const res = await app.inject({
    method: 'GET', url: `/api/v1/my/usage?days=${days}`, headers: user ? { [USER_HEADER]: user } : {},
  });
  return res.json();
}

beforeAll(async () => {
  db = createTestDb();
  await seed();
  app = Fastify();
  app.decorateRequest('ctx', null);
  app.addHook('preHandler', async (request) => {
    (request as any).ctx = { db, config };
    (request as any).tenantId = TENANT_ID;
    (request as any).user = USERS[String(request.headers[USER_HEADER] ?? '')];
  });
  await app.register(registerUsageRoutes);
  await app.ready();
});

afterEach(() => {
  config = {} as GatewayConfig;
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app.close();
  db.close();
});

describe('GET /api/v1/my/usage imagesToday', () => {
  it('reports the caller\'s images today against the default daily limit', async () => {
    const body = await myUsage('owner');

    expect(body.imagesToday).toEqual({ count: 2, limit: IMAGE_GEN_DEFAULTS.perUserDailyLimit });
  });

  it('does not count another account\'s images', async () => {
    const body = await myUsage('other');

    expect(body.imagesToday).toMatchObject({ count: 3 });
  });

  it('ignores images recorded under another tenant', async () => {
    const body = await myUsage('roamer');

    expect(body.imagesToday).toMatchObject({ count: 1 });
  });

  it('ignores usage that is not image generation', async () => {
    const body = await myUsage('chatty');

    expect(body.imagesToday).toMatchObject({ count: 0 });
  });

  it('reports the currently configured daily limit', async () => {
    config = { tools: { imageGeneration: { perUserDailyLimit: 1 } } } as unknown as GatewayConfig;

    const body = await myUsage('owner');

    expect(body.imagesToday).toEqual({ count: 2, limit: 1 });
  });

  it('shows an admin only their own count, not the tenant total', async () => {
    const body = await myUsage('admin');

    expect(body.imagesToday).toMatchObject({ count: 1 });
  });

  it('does not depend on the reporting period', async () => {
    const [week, quarter] = await Promise.all([myUsage('owner', 7), myUsage('owner', 90)]);

    expect(week.imagesToday).toEqual(quarter.imagesToday);
  });

  it('keeps the empty response without an authenticated user', async () => {
    const body = await myUsage();

    expect(body).toEqual({
      totalInput: 0, totalOutput: 0, totalCost: 0, totalRequests: 0, totalCacheRead: 0, totalCacheWrite: 0,
      unpricedRequests: 0, byOperation: [], byModel: [], byDay: [],
    });
  });

  it('omits the count but keeps the summary when the count cannot be read', async () => {
    vi.spyOn(imageSpendGuard, 'dailyUsage').mockRejectedValueOnce(new Error('database unavailable'));

    const body = await myUsage('owner');

    expect([body.imagesToday, body.totalRequests]).toEqual([undefined, 2]);
  });
});
