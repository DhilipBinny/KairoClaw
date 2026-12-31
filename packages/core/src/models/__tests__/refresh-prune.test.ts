import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { compatibleSecretsNamespace } from '@agw/provider-bridge';
import { refreshModelCapabilities } from '../refresh.js';
import type { SecretsStore } from '../../secrets/store.js';

type Caps = Record<string, { provider?: string; source?: string; costPer1M?: unknown }>;

const ENDPOINT = 'nvidia';
const saved = new Map<string, string>();
const secretsStore = { get: (ns: string, key: string) => saved.get(`${ns}.${key}`) } as unknown as SecretsStore;
let stateDir = '';

function auto(provider: string) { return { provider, source: 'auto' }; }

function makeConfig(capabilities: Caps, compatibleCapabilities: Record<string, Caps> = {}) {
  return {
    _stateDir: stateDir,
    providers: { compatible: [{ id: ENDPOINT, name: 'NVIDIA' }] },
    models: { capabilities, compatibleCapabilities },
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Answers each request by URL prefix; anything unlisted fails like an unreachable host. */
function routes(table: Record<string, () => Response>) {
  return vi.fn(async (url: string) => {
    const match = Object.keys(table).find(prefix => String(url).startsWith(prefix));
    return match ? table[match]!() : json({ error: 'not found' }, 404);
  });
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-prune-'));
  fs.writeFileSync(path.join(stateDir, 'config.json'), '{}');
  saved.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('model refresh pruning', () => {
  it('drops auto entries the provider no longer lists', async () => {
    saved.set('providers.openai.apiKey', 'test-openai-key');
    const config = makeConfig({ 'gpt-6-astra': auto('openai'), 'meta/llama-3.1-70b-instruct': auto('openai') });
    vi.stubGlobal('fetch', routes({ 'https://api.openai.com/v1/models': () => json({ data: [{ id: 'gpt-6-astra' }] }) }));

    await refreshModelCapabilities(config as never, secretsStore);

    expect(Object.keys(config.models.capabilities)).toEqual(['gpt-6-astra']);
  });

  it('keeps admin-edited entries and other providers\' entries', async () => {
    saved.set('providers.openai.apiKey', 'test-openai-key');
    const config = makeConfig({
      'gpt-old-priced': { provider: 'openai', source: 'manual', costPer1M: { input: 1, output: 2 } },
      'qwen3:8b': auto('ollama'),
    });
    vi.stubGlobal('fetch', routes({ 'https://api.openai.com/v1/models': () => json({ data: [{ id: 'gpt-6-astra' }] }) }));

    await refreshModelCapabilities(config as never, secretsStore);

    expect(Object.keys(config.models.capabilities).sort()).toEqual(['gpt-6-astra', 'gpt-old-priced', 'qwen3:8b']);
  });

  it('keeps a provider\'s entries when its list comes back incomplete', async () => {
    saved.set('providers.anthropic.apiKey', 'test-anthropic-key');
    const config = makeConfig({ 'claude-old': auto('anthropic') });
    let page = 0;
    vi.stubGlobal('fetch', routes({
      'https://api.anthropic.com/v1/models': () => (++page === 1
        ? json({ data: [{ id: 'claude-new', display_name: 'Claude New' }], has_more: true, last_id: 'claude-new' })
        : json({ error: 'overloaded' }, 529)),
    }));

    await refreshModelCapabilities(config as never, secretsStore);

    expect(Object.keys(config.models.capabilities).sort()).toEqual(['claude-new', 'claude-old']);
  });

  it('drops models an endpoint no longer lists from that endpoint only', async () => {
    saved.set(`${compatibleSecretsNamespace(ENDPOINT)}.baseUrl`, 'https://integrate.example/v1');
    const config = makeConfig({ 'gpt-6-astra': auto('openai') }, { [ENDPOINT]: { 'old/model': auto(ENDPOINT) } });
    vi.stubGlobal('fetch', routes({ 'https://integrate.example/v1/models': () => json({ data: [{ id: 'new/model' }] }) }));

    await refreshModelCapabilities(config as never, secretsStore);

    expect([Object.keys(config.models.compatibleCapabilities[ENDPOINT]!), Object.keys(config.models.capabilities)])
      .toEqual([['new/model'], ['gpt-6-astra']]);
  });

  it('writes the pruned list to the config file', async () => {
    saved.set('providers.openai.apiKey', 'test-openai-key');
    const config = makeConfig({ 'meta/llama-3.1-70b-instruct': auto('openai') });
    vi.stubGlobal('fetch', routes({ 'https://api.openai.com/v1/models': () => json({ data: [{ id: 'gpt-6-astra' }] }) }));

    await refreshModelCapabilities(config as never, secretsStore);
    const onDisk = JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8'));

    expect(Object.keys(onDisk.models.capabilities)).toEqual(['gpt-6-astra']);
  });
});

describe('OpenAI model listing', () => {
  it('lists chat models only, leaving out realtime, audio and speech models', async () => {
    saved.set('providers.openai.apiKey', 'test-openai-key');
    const config = makeConfig({ 'gpt-realtime-2': auto('openai') });
    const listed = ['gpt-6-astra', 'gpt-realtime-2', 'gpt-audio-1.5', 'gpt-4o-mini-tts', 'gpt-image-2'].map(id => ({ id }));
    vi.stubGlobal('fetch', routes({ 'https://api.openai.com/v1/models': () => json({ data: listed }) }));

    await refreshModelCapabilities(config as never, secretsStore);

    expect(Object.keys(config.models.capabilities)).toEqual(['gpt-6-astra']);
  });
});
