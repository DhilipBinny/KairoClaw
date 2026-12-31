import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { authPlugin } from '../../auth/middleware.js';
import { hashApiKey } from '../../auth/keys.js';
import os from 'node:os';
import { registerSystemRoutes } from '../system.js';
import { registerConfigRoutes } from '../config.js';
import { refreshModelCapabilities } from '../../models/refresh.js';
import type { SecretsStore } from '../../secrets/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NVIDIA = 'https://integrate.api.nvidia.com/v1';
const OLD_KEY = 'test-compatible-endpoint-key';
const NEW_KEY = 'test-official-openai-key';

let app: FastifyInstance;
let adminKey: string;
let userKey: string;
const saved = new Map<string, string>();
/** Same semantics as the real store: an empty value deletes the entry. */
function store(ns: string, key: string, value: string) {
  if (value) saved.set(`${ns}.${key}`, value);
  else saved.delete(`${ns}.${key}`);
}
const secretsStore = {
  get: (ns: string, key: string) => saved.get(`${ns}.${key}`),
  set: store,
  setAll: (ns: string, values: Record<string, string>) => { for (const [k, v] of Object.entries(values)) store(ns, k, v); },
} as unknown as SecretsStore;
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-routes-'));
const ORIGINAL_FILE = { providers: { openai: { baseUrl: 'https://config-file.example/v1' } } };

const config = {
  _stateDir: stateDir,
  agent: { timezone: 'UTC' },
  model: { primary: 'anthropic/claude-sonnet-4-6', fallback: '' },
  providers: {
    anthropic: { apiKey: '', baseUrl: '' },
    openai: { apiKey: '', baseUrl: '', defaultModel: 'gpt-4o' },
    ollama: { baseUrl: '' },
  },
  models: { capabilities: {} },
};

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

beforeAll(async () => {
  const db = createDb();
  app = Fastify();
  app.decorateRequest('ctx', null);
  app.addHook('preHandler', async (request) => { (request as any).ctx = { db, config, tenantId: 't1' }; });
  await app.register(authPlugin, { db: db as any });
  await app.register(registerSystemRoutes, { secretsStore });
  await app.register(registerConfigRoutes, {});
  await app.ready();
});

afterAll(async () => {
  await app.close();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

beforeEach(() => {
  saved.clear();
  saved.set('providers.openai.apiKey', OLD_KEY);
  saved.set('providers.openai.baseUrl', NVIDIA);
  config.providers.openai.apiKey = '';
  config.providers.openai.baseUrl = '';
  vi.stubEnv('OPENAI_BASE_URL', '');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [] }))));
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify(ORIGINAL_FILE));
});

function fetchedHosts(): string[] {
  return vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).hostname);
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const send = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, payload, headers: { authorization: `Bearer ${adminKey}` } });

describe('provider credential saves', () => {
  it('refuses a new key without choosing where it goes, keeping the old key and address', async () => {
    const res = await send('PATCH', '/api/v1/admin/providers/openai/credentials', { apiKey: NEW_KEY });
    expect(res.statusCode).toBe(400);
    expect(saved.get('providers.openai.apiKey')).toBe(OLD_KEY);
    expect(saved.get('providers.openai.baseUrl')).toBe(NVIDIA);
  });

  it('sends nothing to the old address when a new key is refused', async () => {
    await send('PATCH', '/api/v1/admin/providers/openai/credentials', { apiKey: NEW_KEY });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(fetch).not.toHaveBeenCalled();
  });

  it('switches to the official API with a new key, storing the official address explicitly', async () => {
    const res = await send('PATCH', '/api/v1/admin/providers/openai/credentials', { apiKey: NEW_KEY, baseUrl: '' });
    expect(res.statusCode).toBe(200);
    expect(saved.get('providers.openai.apiKey')).toBe(NEW_KEY);
    expect(saved.get('providers.openai.baseUrl')).toBe('https://api.openai.com/v1');
  });

  it('sends the new official key only to the official API, even with an environment address set', async () => {
    vi.stubEnv('OPENAI_BASE_URL', 'https://env-gateway.example/v1');
    await send('PATCH', '/api/v1/admin/providers/openai/credentials', { apiKey: NEW_KEY, baseUrl: '' });
    await refreshModelCapabilities(config as never, secretsStore);
    expect(fetchedHosts().length).toBeGreaterThan(0);
    expect(new Set(fetchedHosts())).toEqual(new Set(['api.openai.com']));
  });

  it('rejects a plain http address on the public internet', async () => {
    const res = await send('PATCH', '/api/v1/admin/providers/openai/credentials', { apiKey: NEW_KEY, baseUrl: 'http://gateway.example/v1' });
    expect(res.statusCode).toBe(400);
  });

  it('accepts a plain http address on a private network', async () => {
    const res = await send('PATCH', '/api/v1/admin/providers/openai/credentials', { apiKey: NEW_KEY, baseUrl: 'http://192.168.1.20:8000/v1' });
    expect(res.statusCode).toBe(200);
  });

  it('refuses moving to the official API with the old key still saved', async () => {
    const res = await send('PATCH', '/api/v1/admin/providers/openai/credentials', { baseUrl: '' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('Enter the API key again');
  });

  it('rejects a Base URL that is not a string with a clear error', async () => {
    const res = await send('PATCH', '/api/v1/admin/providers/openai/credentials', { apiKey: NEW_KEY, baseUrl: null });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a Base URL with embedded credentials', async () => {
    const res = await send('PATCH', '/api/v1/admin/providers/openai/credentials', { apiKey: NEW_KEY, baseUrl: 'https://u:p@proxy.example/v1' });
    expect(res.statusCode).toBe(400);
  });
});

describe('bulk config save', () => {
  it('cannot change where provider keys are sent', async () => {
    const res = await send('PUT', '/api/v1/admin/config', { config: { providers: { openai: { baseUrl: 'https://attacker.example/v1' } } } });
    expect(res.statusCode).toBe(200);
    const file = JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8'));
    expect(file.providers.openai.baseUrl).toBe('https://config-file.example/v1');
  });

  it('keeps the resolved runtime address when the file holds a placeholder', async () => {
    fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ providers: { openai: { baseUrl: '${CUSTOM_URL}' } } }));
    config.providers.openai.baseUrl = NVIDIA;
    await send('PUT', '/api/v1/admin/config', { config: { providers: { openai: {} } } });
    expect(config.providers.openai.baseUrl).toBe(NVIDIA);
  });

  it('cannot add a provider key that was not in the file', async () => {
    const res = await send('PUT', '/api/v1/admin/config', { config: { providers: { anthropic: { apiKey: 'test-injected-key' } } } });
    expect(res.statusCode).toBe(200);
    const file = JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8'));
    expect(file.providers.anthropic?.apiKey).toBeUndefined();
  });
});

describe('provider status', () => {
  it('shows where OpenAI requests go even when the address is only in the secrets store', async () => {
    const res = await send('GET', '/api/v1/admin/providers/status');
    expect(res.json().openai).toMatchObject({ hasApiKey: true, endpoint: { host: 'integrate.api.nvidia.com', official: false } });
  });

  it('never returns the key', async () => {
    const res = await send('GET', '/api/v1/admin/providers/status');
    expect(res.body).not.toContain(OLD_KEY);
  });
});

describe('provider connection test', () => {
  it('says the key was not checked when the endpoint lists models without a key', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'deepseek-ai/deepseek-v4-pro' }] }))));
    const res = await send('POST', '/api/v1/admin/providers/test', { provider: 'openai', useExisting: true });
    expect(res.json()).toMatchObject({ success: true, keyVerified: false, endpoint: { host: 'integrate.api.nvidia.com' } });
  });

  it('confirms the key when the endpoint refuses listing without one', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const authed = !!(init?.headers as Record<string, string> | undefined)?.Authorization;
      return authed ? new Response(JSON.stringify({ data: [{ id: 'm1' }] })) : new Response('{}', { status: 401 });
    }));
    const res = await send('POST', '/api/v1/admin/providers/test', { provider: 'openai', useExisting: true });
    expect(res.json()).toMatchObject({ success: true, keyVerified: true });
  });

  it('treats a listing from the official OpenAI API as proof of the key', async () => {
    saved.set('providers.openai.baseUrl', '');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'gpt-5' }] }))));
    const res = await send('POST', '/api/v1/admin/providers/test', { provider: 'openai', useExisting: true });
    expect(res.json()).toMatchObject({ success: true, keyVerified: true, endpoint: { host: 'api.openai.com', official: true } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('will not send the saved key to a different address given in the request', async () => {
    const res = await send('POST', '/api/v1/admin/providers/test', { provider: 'openai', useExisting: true, baseUrl: 'https://elsewhere.example/v1' });
    expect(res.statusCode).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('tests a newly entered key against the official API when the address is empty', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'gpt-5' }] }))));
    const res = await send('POST', '/api/v1/admin/providers/test', { provider: 'openai', apiKey: NEW_KEY, baseUrl: '' });
    expect(res.json().endpoint).toMatchObject({ host: 'api.openai.com', official: true });
    expect(new Set(fetchedHosts())).toEqual(new Set(['api.openai.com']));
  });

  it('will not test the saved key against the official API while a custom address is saved', async () => {
    const res = await send('POST', '/api/v1/admin/providers/test', { provider: 'openai', useExisting: true, baseUrl: '' });
    expect(res.statusCode).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('provider credential removal', () => {
  const removeUrl = (id: string) => `/api/v1/admin/providers/${id}/credentials`;

  it('removes the saved key and address', async () => {
    const res = await send('DELETE', removeUrl('openai'));
    expect(res.statusCode).toBe(200);
    expect([saved.get('providers.openai.apiKey'), saved.get('providers.openai.baseUrl')]).toEqual([undefined, undefined]);
  });

  it('blanks the key and address in config.json so defaults cannot refill them on restart', async () => {
    await send('DELETE', removeUrl('openai'));
    const file = JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8'));
    expect(file.providers.openai).toEqual({ apiKey: '', baseUrl: '' });
  });

  it('changes nothing and reports an error when config.json cannot be updated', async () => {
    fs.writeFileSync(path.join(stateDir, 'config.json'), '{ not json');
    const res = await send('DELETE', removeUrl('openai'));
    expect([res.statusCode, saved.get('providers.openai.apiKey')]).toEqual([500, OLD_KEY]);
  });

  it('refuses while the fallback chain uses the provider', async () => {
    const before = config.model;
    config.model = { ...before, fallbackChain: ['openai/gpt-5'] } as typeof before;
    const res = await send('DELETE', removeUrl('openai'));
    config.model = before;
    expect(res.statusCode).toBe(409);
  });

  it('refuses while model routing uses the provider', async () => {
    const before = config.agent;
    config.agent = { ...before, routing: { forceModel: 'openai/gpt-5' } } as typeof before;
    const res = await send('DELETE', removeUrl('openai'));
    config.agent = before;
    expect(res.statusCode).toBe(409);
  });

  it('cannot clear a saved key through the save endpoint', async () => {
    const res = await send('PATCH', '/api/v1/admin/providers/openai/credentials', { apiKey: '' });
    expect([res.statusCode, saved.get('providers.openai.apiKey')]).toEqual([400, OLD_KEY]);
  });

  it('cannot clear the Ollama address through the save endpoint', async () => {
    saved.set('providers.ollama.baseUrl', 'http://192.168.1.20:11434');
    const res = await send('PATCH', '/api/v1/admin/providers/ollama/credentials', { baseUrl: '' });
    expect([res.statusCode, saved.get('providers.ollama.baseUrl')]).toEqual([400, 'http://192.168.1.20:11434']);
  });

  it('refuses while the default model is the bare provider name', async () => {
    const before = config.model;
    config.model = { ...before, primary: 'openai' } as typeof before;
    const res = await send('DELETE', removeUrl('openai'));
    config.model = before;
    expect(res.statusCode).toBe(409);
  });

  it('updates the config file the server was loaded from', async () => {
    const customPath = path.join(stateDir, 'custom-config.json');
    fs.writeFileSync(customPath, JSON.stringify({ providers: { openai: { apiKey: '${OPENAI_API_KEY}' } } }));
    (config as { _configPath?: string })._configPath = customPath;
    await send('DELETE', removeUrl('openai'));
    delete (config as { _configPath?: string })._configPath;
    expect(JSON.parse(fs.readFileSync(customPath, 'utf8')).providers.openai).toEqual({ apiKey: '', baseUrl: '' });
  });

  it('rejects removal by a signed-in non-admin user', async () => {
    const res = await app.inject({ method: 'DELETE', url: removeUrl('openai'), headers: { authorization: `Bearer ${userKey}` } });
    expect([res.statusCode, saved.get('providers.openai.apiKey')]).toEqual([403, OLD_KEY]);
  });

  it('rejects removal without an admin key', async () => {
    const res = await app.inject({ method: 'DELETE', url: removeUrl('openai') });
    expect([res.statusCode === 401 || res.statusCode === 403, saved.get('providers.openai.apiKey')]).toEqual([true, OLD_KEY]);
  });

  it('shows the provider as not configured afterwards', async () => {
    await send('DELETE', removeUrl('openai'));
    const status = (await send('GET', '/api/v1/admin/providers/status')).json();
    expect(status.openai.hasApiKey).toBe(false);
  });

  it('refuses while the default model uses the provider, keeping the key', async () => {
    saved.set('providers.anthropic.apiKey', OLD_KEY);
    const res = await send('DELETE', removeUrl('anthropic'));
    expect(res.statusCode).toBe(409);
    expect(saved.get('providers.anthropic.apiKey')).toBe(OLD_KEY);
  });

  it('refuses while the image model uses the provider', async () => {
    const before = config.model;
    config.model = { ...before, image: 'openai/gpt-image-2' } as typeof before;
    const res = await send('DELETE', removeUrl('openai'));
    config.model = before;
    expect(res.statusCode).toBe(409);
  });

  it('removes the Ollama address from the store and config.json', async () => {
    saved.set('providers.ollama.baseUrl', 'http://192.168.1.20:11434');
    fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ providers: { ollama: { baseUrl: 'http://203.0.113.5:11434', defaultModel: 'llama3' } } }));
    await send('DELETE', removeUrl('ollama'));
    const file = JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8'));
    expect([saved.get('providers.ollama.baseUrl'), file.providers.ollama]).toEqual([undefined, { baseUrl: '', defaultModel: 'llama3' }]);
  });

  it('shows Ollama as not configured after its address is removed', async () => {
    (config.providers as Record<string, object>).ollama = { baseUrl: 'http://203.0.113.5:11434' };
    await send('DELETE', removeUrl('ollama'));
    const status = (await send('GET', '/api/v1/admin/providers/status')).json();
    expect(status.ollama.configured).toBe(false);
  });

  it('refuses providers without a removable key', async () => {
    const res = await send('DELETE', removeUrl('kairo-premium'));
    expect(res.statusCode).toBe(400);
  });
});

describe('model price overrides', () => {
  const url = '/api/v1/admin/models/capabilities';

  it('refuses a negative price without saving it', async () => {
    const res = await send('PATCH', url, { modelId: 'claude-sonnet-4-6', capabilities: { costPer1M: { input: 3, output: 15, cacheRead: -1 } } });

    expect(res.statusCode).toBe(400);
    const file = JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8'));
    expect(file.models?.capabilities?.['claude-sonnet-4-6']).toBeUndefined();
  });

  it('saves valid prices', async () => {
    const res = await send('PATCH', url, { modelId: 'claude-sonnet-4-6', capabilities: { costPer1M: { input: 3, output: 15 } } });

    expect(res.statusCode).toBe(200);
  });

  it('keeps an explicit cache rate when prices are saved again with the same input price', async () => {
    await send('PATCH', url, { modelId: 'claude-opus-5-6', capabilities: { costPer1M: { input: 4, output: 20, cacheRead: 0.3 } } });

    await send('PATCH', url, { modelId: 'claude-opus-5-6', capabilities: { costPer1M: { input: 4, output: 25 } } });

    const file = JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8'));
    expect(file.models.capabilities['claude-opus-5-6'].costPer1M).toEqual({ input: 4, output: 25, cacheRead: 0.3 });
  });
});

describe('Gemini provider', () => {
  const GEMINI_KEY = 'test-gemini-key';
  const geminiUrl = '/api/v1/admin/providers/gemini/credentials';
  const modelList = { models: [
    { name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1048576 },
    { name: 'models/gemini-3.8-flash-tts', supportedGenerationMethods: ['generateContent'] },
  ] };
  const listing = () => vi.fn(async () => new Response(JSON.stringify(modelList)));
  const invalidKey = () => vi.fn(async () => new Response(JSON.stringify({
    error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] },
  }), { status: 400 }));

  it('checks a new key with Google and saves it', async () => {
    vi.stubGlobal('fetch', listing());

    const res = await send('PATCH', geminiUrl, { apiKey: ` ${GEMINI_KEY} ` });

    expect(res.statusCode).toBe(200);
    expect(saved.get('providers.gemini.apiKey')).toBe(GEMINI_KEY);
    const keyedHosts = vi.mocked(fetch).mock.calls
      .filter(([, init]) => (init?.headers as Record<string, string> | undefined)?.['x-goog-api-key'] === GEMINI_KEY)
      .map(([url]) => new URL(String(url)).hostname);
    expect(new Set(keyedHosts)).toEqual(new Set(['generativelanguage.googleapis.com']));
  });

  it('does not save a key Google rejects', async () => {
    vi.stubGlobal('fetch', invalidKey());

    const res = await send('PATCH', geminiUrl, { apiKey: GEMINI_KEY });

    expect([res.statusCode, saved.get('providers.gemini.apiKey')]).toEqual([400, undefined]);
    expect(res.json().error).toContain('API key not valid');
  });

  it('refuses an address, since Gemini always uses Google\'s API', async () => {
    const res = await send('PATCH', geminiUrl, { apiKey: GEMINI_KEY, baseUrl: 'https://elsewhere.example' });

    expect(res.statusCode).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('cannot clear the key through the save endpoint', async () => {
    saved.set('providers.gemini.apiKey', GEMINI_KEY);

    const res = await send('PATCH', geminiUrl, { apiKey: ' ' });

    expect([res.statusCode, saved.get('providers.gemini.apiKey')]).toEqual([400, GEMINI_KEY]);
  });

  it('lists only chat models when testing the saved key', async () => {
    saved.set('providers.gemini.apiKey', GEMINI_KEY);
    vi.stubGlobal('fetch', listing());

    const res = await send('POST', '/api/v1/admin/providers/test', { provider: 'gemini', useExisting: true });

    expect(res.json()).toMatchObject({ success: true, keyVerified: true, models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }] });
    expect(res.json().models).toHaveLength(1);
  });

  it('reports a failed test without saving anything', async () => {
    vi.stubGlobal('fetch', invalidKey());

    const res = await send('POST', '/api/v1/admin/providers/test', { provider: 'gemini', apiKey: GEMINI_KEY });

    expect(res.json()).toMatchObject({ success: false });
    expect(saved.get('providers.gemini.apiKey')).toBeUndefined();
  });

  it('shows the key as saved without returning it', async () => {
    saved.set('providers.gemini.apiKey', GEMINI_KEY);

    const res = await send('GET', '/api/v1/admin/providers/status');

    expect(res.json().gemini).toEqual({ hasApiKey: true, configured: true });
    expect(res.body).not.toContain(GEMINI_KEY);
  });

  it('removes the key', async () => {
    saved.set('providers.gemini.apiKey', GEMINI_KEY);

    const res = await send('DELETE', geminiUrl);

    expect([res.statusCode, saved.get('providers.gemini.apiKey')]).toEqual([200, undefined]);
  });

  it('refuses removal while the default model uses Gemini', async () => {
    saved.set('providers.gemini.apiKey', GEMINI_KEY);
    config.model.primary = 'gemini/gemini-3.8-flash';

    const res = await send('DELETE', geminiUrl);
    config.model.primary = 'anthropic/claude-sonnet-4-6';

    expect([res.statusCode, saved.get('providers.gemini.apiKey')]).toEqual([409, GEMINI_KEY]);
  });

  it('adds Gemini chat models to the model list on refresh', async () => {
    saved.set('providers.gemini.apiKey', GEMINI_KEY);
    saved.delete('providers.openai.apiKey');
    saved.delete('providers.openai.baseUrl');
    vi.stubGlobal('fetch', listing());

    await refreshModelCapabilities(config as never, secretsStore);
    const caps = config.models.capabilities as Record<string, { provider?: string; contextWindow?: number }>;

    expect(caps['gemini-3.8-flash']).toMatchObject({ provider: 'gemini', contextWindow: 1048576 });
    expect(caps['gemini-3.8-flash-tts']).toBeUndefined();
  });

  it('rejects a key save by a non-admin user', async () => {
    const res = await app.inject({ method: 'PATCH', url: geminiUrl, payload: { apiKey: GEMINI_KEY }, headers: { authorization: `Bearer ${userKey}` } });

    expect(res.statusCode).toBe(403);
    expect(saved.get('providers.gemini.apiKey')).toBeUndefined();
  });
});

describe('Gemini key handling', () => {
  it('refuses a pasted key with a line break without echoing it', async () => {
    const pasted = 'first-part\nsecond-part';

    const res = await send('PATCH', '/api/v1/admin/providers/gemini/credentials', { apiKey: pasted });

    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain('first-part');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps the key removed when a removal arrives while a save is being checked', async () => {
    saved.set('providers.gemini.apiKey', 'old-gemini-key');
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal('fetch', vi.fn(async () => { await gate; return new Response(JSON.stringify({ models: [] })); }));

    const save = send('PATCH', '/api/v1/admin/providers/gemini/credentials', { apiKey: 'new-gemini-key' });
    await new Promise((r) => setTimeout(r, 10));
    const removal = send('DELETE', '/api/v1/admin/providers/gemini/credentials');
    release();
    await Promise.all([save, removal]);

    expect(saved.get('providers.gemini.apiKey')).toBeUndefined();
  });
});
