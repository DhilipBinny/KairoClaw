import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { authPlugin } from '../../auth/middleware.js';
import { hashApiKey } from '../../auth/keys.js';
import { registerImageGenerationRoutes } from '../image-generation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OPENAI_KEY = 'sk-route-test-secret';

let app: FastifyInstance;
let adminKey: string;
let userKey: string;

function createDb() {
  const sqlite = new Database(':memory:');
  const dir = path.join(__dirname, '..', '..', 'db', 'migrations', 'sqlite');
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'));
  }
  sqlite.prepare(`INSERT INTO tenants (id, name, slug) VALUES ('t1','Test','test')`).run();
  adminKey = 'agw_sk_admin_' + crypto.randomUUID();
  userKey = 'agw_sk_user_' + crypto.randomUUID();
  sqlite.prepare(`INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES (?, 't1','A','admin',?,1,0)`).run(crypto.randomUUID(), hashApiKey(adminKey));
  sqlite.prepare(`INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES (?, 't1','U','user',?,1,1)`).run(crypto.randomUUID(), hashApiKey(userKey));
  return {
    async run(sql: string, p?: unknown[]) { return sqlite.prepare(sql).run(...(p || [])); },
    async get<T>(sql: string, p?: unknown[]) { return sqlite.prepare(sql).get(...(p || [])) as T; },
    async query<T>(sql: string, p?: unknown[]) { return sqlite.prepare(sql).all(...(p || [])) as T[]; },
    close() { sqlite.close(); },
  };
}

const config = {
  model: { primary: 'anthropic/claude-sonnet-4-6', fallback: '', image: 'openai/gpt-image-2.6-flare' },
  providers: { openai: { apiKey: '', baseUrl: '', defaultModel: 'gpt-4o' } },
  tools: {},
};
const secretsStore = { get: (ns: string, key: string) => (ns === 'providers.openai' && key === 'apiKey' ? OPENAI_KEY : undefined) };

beforeAll(async () => {
  const db = createDb();
  app = Fastify();
  app.decorateRequest('ctx', null);
  app.addHook('preHandler', async (request) => { (request as any).ctx = { db, config, tenantId: 't1' }; });
  await app.register(authPlugin, { db: db as any });
  await app.register(registerImageGenerationRoutes, { secretsStore });
  await app.ready();
});

afterAll(async () => { await app.close(); });
afterEach(() => { vi.unstubAllGlobals(); });

const get = (url: string, key: string) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${key}` } });

describe('image generation admin routes', () => {
  it('rejects a non-admin user', async () => {
    const res = await get('/api/v1/admin/image-generation', userKey);
    expect(res.statusCode).toBe(403);
  });

  it('shows the admin which providers have a key without returning the key', async () => {
    const res = await get('/api/v1/admin/image-generation', adminKey);
    expect(res.json()).toMatchObject({ model: 'openai/gpt-image-2.6-flare', providers: [{ id: 'openai', hasKey: true }], spentThisMonthUsd: 0 });
    expect(res.body).not.toContain(OPENAI_KEY);
  });

  it('lists image models from the provider', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'gpt-4o' }, { id: 'gpt-image-2.6-flare' }] }))));
    const res = await get('/api/v1/admin/image-generation/models?provider=openai', adminKey);
    expect(res.json()).toEqual({ models: ['gpt-image-2.6-flare'] });
  });

  it('does not pass provider error text through when listing fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: `bad key ${OPENAI_KEY}` } }), { status: 401 })));
    const res = await get('/api/v1/admin/image-generation/models?provider=openai', adminKey);
    expect([res.statusCode, res.body.includes(OPENAI_KEY)]).toEqual([502, false]);
  });

  it('rejects an unknown provider', async () => {
    const res = await get('/api/v1/admin/image-generation/models?provider=anthropic', adminKey);
    expect(res.statusCode).toBe(400);
  });

  it('tests the configured model without generating an image', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'gpt-image-2.6-flare' }] })));
    vi.stubGlobal('fetch', fetchFn);
    const res = await app.inject({ method: 'POST', url: '/api/v1/admin/image-generation/test', headers: { authorization: `Bearer ${adminKey}` }, payload: {} });
    expect(res.json()).toMatchObject({ ok: true });
    expect(String((fetchFn.mock.calls[0] as unknown[])[0])).toMatch(/\/models$/);
  });
});
