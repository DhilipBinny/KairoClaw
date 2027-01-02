/**
 * Saving `agent.modelChoice` through the admin config route: validated,
 * written to disk before it takes effect, and announced to listeners.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { authPlugin } from '../../auth/middleware.js';
import { hashApiKey } from '../../auth/keys.js';
import { registerConfigRoutes } from '../config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agw-model-choice-'));
const configFile = path.join(stateDir, 'config.json');
const config = { _stateDir: stateDir, agent: { timezone: 'UTC', modelChoice: 'admin_only' } } as Record<string, unknown> & { agent: { modelChoice: string } };
const onConfigChange = vi.fn(async () => undefined);
let app: FastifyInstance;
let adminKey: string;

function createDb() {
  const sqlite = new Database(':memory:');
  const dir = path.join(__dirname, '..', '..', 'db', 'migrations', 'sqlite');
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'));
  sqlite.prepare(`INSERT INTO tenants (id, name, slug) VALUES ('t1','Test','test')`).run();
  adminKey = 'agw_sk_admin_' + crypto.randomUUID();
  sqlite.prepare(`INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES (?, 't1','A','admin',?,1,0)`).run(crypto.randomUUID(), hashApiKey(adminKey));
  return {
    async run(sql: string, p?: unknown[]) { return sqlite.prepare(sql).run(...(p || [])); },
    async get<T>(sql: string, p?: unknown[]) { return sqlite.prepare(sql).get(...(p || [])) as T; },
    async query<T>(sql: string, p?: unknown[]) { return sqlite.prepare(sql).all(...(p || [])) as T[]; },
  };
}

beforeAll(async () => {
  const db = createDb();
  app = Fastify();
  app.decorateRequest('ctx', null);
  app.addHook('preHandler', async (request) => { (request as any).ctx = { db, config, tenantId: 't1' }; });
  await app.register(authPlugin, { db: db as any });
  await app.register(registerConfigRoutes, { onConfigChange });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

beforeEach(() => {
  config.agent.modelChoice = 'admin_only';
  onConfigChange.mockClear();
  fs.rmSync(configFile, { recursive: true, force: true });
  fs.writeFileSync(configFile, JSON.stringify({ agent: { timezone: 'UTC' } }));
});

const save = (value: unknown) => app.inject({
  method: 'PATCH', url: '/api/v1/admin/config', headers: { authorization: `Bearer ${adminKey}` }, payload: { path: 'agent.modelChoice', value },
});

describe('saving agent.modelChoice', () => {
  it('applies a valid value, writes it to disk and tells listeners', async () => {
    const res = await save('all');

    const onDisk = JSON.parse(fs.readFileSync(configFile, 'utf8')).agent.modelChoice;
    expect([res.statusCode, config.agent.modelChoice, onDisk, onConfigChange.mock.calls[0]]).toEqual([200, 'all', 'all', ['agent.modelChoice', 'all']]);
  });

  it('rejects an unknown value and changes nothing', async () => {
    const res = await save('everyone');

    expect([res.statusCode, config.agent.modelChoice]).toEqual([400, 'admin_only']);
  });

  it('leaves the running setting alone when the file cannot be written', async () => {
    fs.rmSync(configFile);
    fs.mkdirSync(configFile);
    const readable = JSON.stringify({ agent: { timezone: 'UTC' } });
    vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => readable);

    const res = await save('off');

    expect([res.statusCode, config.agent.modelChoice, onConfigChange.mock.calls.length]).toEqual([500, 'admin_only', 0]);
  });
});
