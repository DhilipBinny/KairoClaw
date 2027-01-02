import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { SessionRepository } from '../../db/repositories/session.js';
import { registerSessionRoutes } from '../sessions.js';

const TENANT_ID = 'test-tenant';
const USER_HEADER = 'x-test-user';
const USERS: Record<string, { id: string; role: string }> = {
  owner: { id: 'user-owner', role: 'user' },
  admin: { id: 'user-admin', role: 'admin' },
};

let app: FastifyInstance;
let db: TestDb;

async function seed(): Promise<void> {
  const addUser = 'INSERT INTO users (id, tenant_id, name, role) VALUES (?, ?, ?, ?)';
  await db.run(addUser, [USERS.owner!.id, TENANT_ID, 'Owner', USERS.owner!.role]);
  await db.run(addUser, [USERS.admin!.id, TENANT_ID, 'Admin', USERS.admin!.role]);
  const repo = new SessionRepository(db as never);
  await repo.create({ id: 'own', tenantId: TENANT_ID, userId: USERS.owner!.id, channel: 'web', chatId: 'web:own' });
  await repo.create({ id: 'admins', tenantId: TENANT_ID, userId: USERS.admin!.id, channel: 'telegram', chatId: 'telegram:1' });
  await repo.create({ id: 'ownerless', tenantId: TENANT_ID, channel: 'whatsapp', chatId: 'whatsapp:2' });
  await repo.create({ id: 'cron-run', tenantId: TENANT_ID, userId: USERS.admin!.id, channel: 'cron', chatId: 'cron:job' });
}

const listIds = async (user?: string) => {
  const res = await app.inject({ method: 'GET', url: '/api/v1/sessions', headers: user ? { [USER_HEADER]: user } : {} });
  return (res.json().sessions as Array<{ id: string }>).map((s) => s.id).sort();
};

beforeAll(async () => {
  db = createTestDb();
  await seed();
  app = Fastify();
  app.decorateRequest('ctx', null);
  app.addHook('preHandler', async (request) => {
    (request as any).ctx = { db };
    (request as any).tenantId = TENANT_ID;
    (request as any).user = USERS[String(request.headers[USER_HEADER] ?? '')];
  });
  await app.register(registerSessionRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  db.close();
});

describe('GET /api/v1/sessions visibility', () => {
  it('lists only the caller\'s own sessions for a non-admin', async () => {
    const ids = await listIds('owner');

    expect(ids).toEqual(['own']);
  });

  it('lists every non-scheduled tenant session for an admin', async () => {
    const ids = await listIds('admin');

    expect(ids).toEqual(['admins', 'own', 'ownerless']);
  });

  it('lists nothing without an authenticated user', async () => {
    const ids = await listIds();

    expect(ids).toEqual([]);
  });
});
