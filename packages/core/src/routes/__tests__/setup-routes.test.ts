import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { SQLiteAdapter } from '../../db/index.js';
import { authPlugin } from '../../auth/middleware.js';
import { registerAuthRoutes } from '../auth.js';
import { registerSetupRoutes } from '../setup.js';
import { registerHealthRoutes } from '../health.js';
import { seedDatabase } from '../../db/seed.js';
import { issueSetupToken } from '../../auth/setup.js';
import { AuditService } from '../../security/audit.js';
import { AUTH_FAIL_RATE_LIMIT, SETUP_ROUTE, SETUP_TOKEN_TTL_MS } from '../../constants.js';
import { countRows, createMigratedDb, defaultTenantId, issuedToken, newApiKey, tamperToken } from '../../auth/__tests__/setup-db.js';

let db: SQLiteAdapter;
let app: FastifyInstance;
let tenantId: string;
let token: string;

async function buildApp(auditService: AuditService = new AuditService(db)): Promise<FastifyInstance> {
  const server = Fastify();
  server.decorateRequest('ctx', null);
  server.addHook('onRequest', async (request) => {
    (request as unknown as { ctx: unknown }).ctx = { db, config: {} };
  });
  await server.register(authPlugin, { db, auditService });
  await server.register(registerHealthRoutes);
  await server.register(registerAuthRoutes);
  await server.register(registerSetupRoutes, { tenantId, auditService });
  await server.ready();
  return server;
}

function setup(body: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: SETUP_ROUTE, payload: body });
}

beforeEach(async () => {
  db = await createMigratedDb();
  await seedDatabase(db, {});
  tenantId = await defaultTenantId(db);
  token = issuedToken(await issueSetupToken(db, tenantId));
  app = await buildApp();
});

afterEach(async () => {
  await app.close();
  db.close();
});

describe('POST /api/v1/auth/setup', () => {
  it('creates the admin, returns the login identity shape and is not cacheable', async () => {
    const apiKey = newApiKey();

    const res = await setup({ token, name: '  Owner  ', apiKey });

    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toEqual({
      user: { id: expect.any(String), name: 'Owner', role: 'admin', email: null },
      tenantId,
    });
    expect(res.body).not.toContain(token);
  });

  it('issues a permanent key that authenticates protected routes', async () => {
    const apiKey = newApiKey();
    await setup({ token, name: 'Owner', apiKey });

    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${apiKey}` } });

    expect(me.statusCode).toBe(200);
    expect(me.json().user).toMatchObject({ role: 'admin', tenantId });
  });

  it('lets exactly one of several simultaneous requests create the admin', async () => {
    const responses = await Promise.all(Array.from({ length: 5 }, () => setup({ token, name: 'Owner', apiKey: newApiKey() })));

    expect(responses.map(r => r.statusCode).sort()).toEqual([200, 401, 401, 401, 401]);
    expect(await countRows(db, 'users')).toBe(1);
  });

  it('answers a wrong token with the generic error and creates no user', async () => {
    const res = await setup({ token: tamperToken(token), name: 'Owner', apiKey: newApiKey() });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'Invalid or expired setup token' });
    expect(await countRows(db, 'users')).toBe(0);
  });

  it('gives a replayed token the same generic error', async () => {
    await setup({ token, name: 'Owner', apiKey: newApiKey() });

    const replay = await setup({ token, name: 'Attacker', apiKey: newApiKey() });

    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toEqual({ error: 'Invalid or expired setup token' });
    expect(await countRows(db, 'users')).toBe(1);
  });

  it('rejects an API key that is not in the generated format', async () => {
    const res = await setup({ token, name: 'Owner', apiKey: 'agw_sk_password123' });

    expect(res.statusCode).toBe(400);
    expect(await countRows(db, 'setup_tokens')).toBe(1);
  });

  it('rejects a blank admin name', async () => {
    const res = await setup({ token, name: '   ', apiKey: newApiKey() });

    expect(res.statusCode).toBe(400);
  });

  it('rejects client-chosen role or tenant fields', async () => {
    const res = await setup({ token, name: 'Owner', apiKey: newApiKey(), role: 'admin', tenantId: 'other' });

    expect(res.statusCode).toBe(400);
    expect(await countRows(db, 'users')).toBe(0);
  });

  it('throttles repeated attempts from one address with 429', async () => {
    const attempts = Array.from({ length: AUTH_FAIL_RATE_LIMIT }, () => setup({ token: 'wrong', name: 'X', apiKey: newApiKey() }));
    await Promise.all(attempts);

    const res = await setup({ token, name: 'Owner', apiKey: newApiKey() });

    expect(res.statusCode).toBe(429);
    expect(await countRows(db, 'users')).toBe(0);
  });

  it('keeps credentials out of the audit log', async () => {
    const apiKey = newApiKey();
    await setup({ token: 'agw_setup_wrong', name: 'Owner', apiKey });
    await setup({ token, name: 'Owner', apiKey });

    const rows = await db.query<{ action: string; details: string }>('SELECT action, details FROM audit_log ORDER BY id');

    expect(rows.map(r => r.action)).toEqual(['setup.rejected', 'setup.redeemed']);
    expect(JSON.parse(rows[0].details)).toEqual({ reason: 'token_mismatch' });
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain(token);
    expect(dump).not.toContain('agw_setup_wrong');
    expect(dump).not.toContain(apiKey);
  });
});

/**
 * An audit writer whose transaction stays open across a macrotask, the way a
 * slow disk would hold it. Without the redemption queue covering the audit
 * write, the next queued handler's BEGIN lands inside this transaction.
 */
class SlowAuditService extends AuditService {
  override async log(entry: Parameters<AuditService['log']>[0]): Promise<void> {
    await db.transaction(async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      await db.run('INSERT INTO audit_log (tenant_id, action, details, prev_hash, entry_hash) VALUES (?, ?, ?, ?, ?)',
        [entry.tenantId, entry.action, JSON.stringify(entry.details ?? {}), '', crypto.randomUUID()]);
    });
  }
}

describe('overlapping setup requests with a slow audit write', () => {
  it('returns one success and generic rejections, never a transaction error', async () => {
    await app.close();
    app = await buildApp(new SlowAuditService(db));

    const responses = await Promise.all(Array.from({ length: 4 }, () => setup({ token, name: 'Owner', apiKey: newApiKey() })));

    expect(responses.map(r => r.statusCode).sort()).toEqual([200, 401, 401, 401]);
    expect(responses.filter(r => r.statusCode === 401).map(r => r.json().error))
      .toEqual(Array(3).fill('Invalid or expired setup token'));
    expect(await countRows(db, 'users')).toBe(1);
  });
});

describe('setup token is not an ordinary credential', () => {
  it('fails on the login endpoint', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { apiKey: token } });

    expect(res.statusCode).toBe(401);
  });

  it('fails as a bearer token', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${token}` } });

    expect(res.statusCode).toBe(401);
  });

  it('fails as a query token, including on media paths', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/media/a.png?token=${encodeURIComponent(token)}` });

    expect(res.statusCode).toBe(401);
  });
});

describe('GET /api/v1/health first-run state', () => {
  async function health() {
    return (await app.inject({ method: 'GET', url: '/api/v1/health' })).json();
  }

  it('reports first run while setup is pending, without token material', async () => {
    const body = await health();

    expect(body.firstRun).toBe(true);
    expect(body.setupExpired).toBeUndefined();
    const row = await db.get<{ token_hash: string }>('SELECT token_hash FROM setup_tokens');
    expect(JSON.stringify(body)).not.toContain(row!.token_hash);
    expect(JSON.stringify(body)).not.toContain(token);
  });

  it('flags an expired setup token so the UI can ask for a restart', async () => {
    const past = new Date(Date.now() - SETUP_TOKEN_TTL_MS - 1000);
    await issueSetupToken(db, tenantId, past);

    const body = await health();

    expect(body).toMatchObject({ firstRun: true, setupExpired: true });
  });

  it('stops reporting first run once the admin exists, even with no sessions', async () => {
    await setup({ token, name: 'Owner', apiKey: newApiKey() });

    const body = await health();

    expect(body.firstRun).toBe(false);
  });
});
