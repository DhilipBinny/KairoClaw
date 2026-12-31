import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import type { GatewayConfig } from '@agw/types';
import { authPlugin } from '../../auth/middleware.js';
import { hashApiKey } from '../../auth/keys.js';
import { registerCompatibleProviderRoutes } from '../compatible-providers.js';
import type { SecretsStore } from '../../secrets/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** A public test address (TEST-NET-3), so no DNS lookup is needed. */
const ENDPOINT_URL = 'https://203.0.113.10/v1';
const OTHER_URL = 'https://203.0.113.20/v1';
const KEY = 'test-endpoint-key';
const NS = 'providers.compatible.nvidia';

let app: FastifyInstance;
let adminKey: string;
let userKey: string;
const saved = new Map<string, string>();
function store(ns: string, key: string, value: string) {
  if (value) saved.set(`${ns}.${key}`, value);
  else saved.delete(`${ns}.${key}`);
}
const secretsStore = {
  get: (ns: string, key: string) => saved.get(`${ns}.${key}`),
  set: store,
  setAll: (ns: string, values: Record<string, string>) => { for (const [k, v] of Object.entries(values)) store(ns, k, v); },
  hasKey: (ns: string, key: string) => saved.has(`${ns}.${key}`),
  deleteNamespace: (ns: string) => { for (const k of [...saved.keys()]) if (k.startsWith(`${ns}.`)) saved.delete(k); },
} as unknown as SecretsStore;
const reinitProviders = vi.fn(async () => undefined);
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compatible-routes-'));
const configPath = path.join(stateDir, 'config.json');

const config = {
  _stateDir: stateDir,
  model: { primary: 'anthropic/claude-sonnet-4-6', fallback: '' },
  providers: { anthropic: {}, openai: {}, ollama: {}, compatible: [] },
  models: { capabilities: {}, compatibleCapabilities: {} },
} as unknown as GatewayConfig;

function createDb() {
  const sqlite = new Database(':memory:');
  const dir = path.join(__dirname, '..', '..', 'db', 'migrations', 'sqlite');
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'));
  }
  sqlite.prepare(`INSERT INTO tenants (id, name, slug) VALUES ('t1','Test','test')`).run();
  adminKey = 'agw_sk_admin_' + crypto.randomUUID();
  sqlite.prepare(`INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES (?, 't1','A','admin',?,1,0)`).run(crypto.randomUUID(), hashApiKey(adminKey));
  userKey = 'agw_sk_user_' + crypto.randomUUID();
  sqlite.prepare(`INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES (?, 't1','U','user',?,1,0)`).run(crypto.randomUUID(), hashApiKey(userKey));
  return {
    async run(sql: string, p?: unknown[]) { return sqlite.prepare(sql).run(...(p || [])); },
    async get<T>(sql: string, p?: unknown[]) { return sqlite.prepare(sql).get(...(p || [])) as T; },
    async query<T>(sql: string, p?: unknown[]) { return sqlite.prepare(sql).all(...(p || [])) as T[]; },
  };
}

function modelsResponse(ids: string[]): Response {
  return new Response(JSON.stringify({ data: ids.map(id => ({ id })) }), { status: 200 });
}

function send(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown, key = adminKey) {
  return app.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(body ? { payload: body as object } : {}) });
}

const create = (overrides: Record<string, unknown> = {}) =>
  send('POST', '/api/v1/admin/providers/compatible', { id: 'nvidia', name: 'NVIDIA', baseUrl: ENDPOINT_URL, apiKey: KEY, ...overrides });

beforeAll(async () => {
  const db = createDb();
  app = Fastify();
  app.decorateRequest('ctx', null);
  app.addHook('preHandler', async (request) => { (request as any).ctx = { db, config, tenantId: 't1' }; });
  await app.register(authPlugin, { db: db as any });
  await app.register(registerCompatibleProviderRoutes, { secretsStore, providerRegistry: { reinitProviders } as never });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

beforeEach(() => {
  saved.clear();
  config.providers.compatible = [];
  config.model.primary = 'anthropic/claude-sonnet-4-6';
  config.models.compatibleCapabilities = {};
  fs.writeFileSync(configPath, JSON.stringify({ providers: {} }));
  vi.stubGlobal('fetch', vi.fn(async () => modelsResponse(['deepseek-ai/deepseek-v4-pro'])));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OpenAI-compatible endpoints', () => {
  it('adds an endpoint: entry in config.json, key and address only in secrets', async () => {
    const res = await create();

    const file = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(res.statusCode).toBe(200);
    expect(file.providers.compatible).toEqual([{ id: 'nvidia', name: 'NVIDIA', localNetwork: false }]);
    expect([saved.get(`${NS}.apiKey`), saved.get(`${NS}.baseUrl`)]).toEqual([KEY, ENDPOINT_URL]);
    expect(JSON.stringify(file)).not.toContain(KEY);
  });

  it('returns the models the endpoint lists', async () => {
    const res = await create();

    expect(res.json().models).toEqual(['deepseek-ai/deepseek-v4-pro']);
  });

  it('never returns the key', async () => {
    await create();

    const res = await send('GET', '/api/v1/admin/providers/compatible');

    expect(res.json().endpoints[0]).toMatchObject({ id: 'nvidia', hasApiKey: true, host: '203.0.113.10' });
    expect(res.body).not.toContain(KEY);
  });

  it('refuses an id used by a built-in provider', async () => {
    const res = await create({ id: 'openai' });

    expect(res.statusCode).toBe(400);
  });

  it('refuses a malformed id', async () => {
    const res = await create({ id: 'Bad Id!' });

    expect(res.statusCode).toBe(400);
  });

  it('refuses a duplicate id', async () => {
    await create();

    const res = await create();

    expect(res.statusCode).toBe(409);
  });

  it('refuses a private address unless the endpoint is marked local', async () => {
    const res = await create({ baseUrl: 'https://10.0.0.5/v1' });

    expect(res.statusCode).toBe(400);
    expect(config.providers.compatible).toEqual([]);
  });

  it('refuses the cloud metadata address even when marked local', async () => {
    const res = await create({ baseUrl: 'http://169.254.169.254/v1', localNetwork: true });

    expect(res.statusCode).toBe(400);
  });

  it('saves nothing when the endpoint cannot list models', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 401 })));

    const res = await create();

    expect([res.statusCode, saved.size, config.providers.compatible?.length]).toEqual([400, 0, 0]);
  });

  it('refuses redirects when listing models', async () => {
    await create();

    const init = vi.mocked(fetch).mock.calls[0][1] as RequestInit;
    expect(init.redirect).toBe('error');
  });

  it('drops the saved key when the address changes without a new key', async () => {
    await create();

    await send('PATCH', '/api/v1/admin/providers/compatible/nvidia', { baseUrl: OTHER_URL });

    expect([saved.get(`${NS}.baseUrl`), saved.get(`${NS}.apiKey`)]).toEqual([OTHER_URL, undefined]);
  });

  it('does not send the saved key to a new address when testing', async () => {
    await create();

    await send('POST', '/api/v1/admin/providers/compatible/test', { baseUrl: OTHER_URL, endpointId: 'nvidia' });

    const init = vi.mocked(fetch).mock.calls.at(-1)![1] as RequestInit;
    expect(init.headers).toEqual({});
  });

  it('renames without touching the connection', async () => {
    await create();
    vi.mocked(fetch).mockClear();

    await send('PATCH', '/api/v1/admin/providers/compatible/nvidia', { name: 'NVIDIA NIM' });

    expect([config.providers.compatible?.[0].name, vi.mocked(fetch).mock.calls.length, saved.get(`${NS}.apiKey`)])
      .toEqual(['NVIDIA NIM', 0, KEY]);
  });

  it('refuses removal while a model role uses the endpoint', async () => {
    await create();
    config.model.primary = 'nvidia/deepseek-ai/deepseek-v4-pro';

    const res = await send('DELETE', '/api/v1/admin/providers/compatible/nvidia');

    expect(res.statusCode).toBe(409);
    expect(saved.get(`${NS}.apiKey`)).toBe(KEY);
  });

  it('removes the endpoint, its secrets and its models', async () => {
    await create();
    config.models.compatibleCapabilities = { nvidia: { m: {} } };

    const res = await send('DELETE', '/api/v1/admin/providers/compatible/nvidia');

    const file = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect([res.statusCode, file.providers.compatible, saved.size, config.models.compatibleCapabilities])
      .toEqual([200, [], 0, {}]);
  });

  it('refuses a new key sent without its address', async () => {
    await create();

    const res = await send('PATCH', '/api/v1/admin/providers/compatible/nvidia', { apiKey: 'another-key' });

    expect([res.statusCode, saved.get(`${NS}.apiKey`)]).toEqual([400, KEY]);
  });

  it('forgets discovered models and prices when the address changes', async () => {
    await create();
    config.models.compatibleCapabilities = { nvidia: { m: { costPer1M: { input: 1, output: 2 } } } };

    await send('PATCH', '/api/v1/admin/providers/compatible/nvidia', { baseUrl: OTHER_URL, apiKey: KEY });

    expect(config.models.compatibleCapabilities?.nvidia?.m).toBeUndefined();
  });

  it('keeps discovered models when only the name changes', async () => {
    await create();
    config.models.compatibleCapabilities = { nvidia: { m: {} } };

    await send('PATCH', '/api/v1/admin/providers/compatible/nvidia', { name: 'Renamed' });

    expect(config.models.compatibleCapabilities).toEqual({ nvidia: { m: {} } });
  });

  it('refuses an id that existing model names already start with', async () => {
    config.models.capabilities = { 'deepseek-ai/deepseek-v4-pro': {} };

    const res = await create({ id: 'deepseek-ai' });

    config.models.capabilities = {};
    expect(res.statusCode).toBe(409);
  });

  it('does not bring back an endpoint removed while an update was checking it', async () => {
    await create();
    let release!: () => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>(resolve => {
      release = () => resolve(modelsResponse(['m']));
    }));
    const update = send('PATCH', '/api/v1/admin/providers/compatible/nvidia', { baseUrl: OTHER_URL, apiKey: KEY });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const removal = send('DELETE', '/api/v1/admin/providers/compatible/nvidia');

    release();
    await Promise.all([update, removal]);

    expect([config.providers.compatible, saved.size]).toEqual([[], 0]);
  });

  it('is admin only', async () => {
    const res = await send('GET', '/api/v1/admin/providers/compatible', undefined, userKey);

    expect(res.statusCode).toBe(403);
  });
});
