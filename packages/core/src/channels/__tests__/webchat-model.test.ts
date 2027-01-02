/**
 * Web chat model picker: reading and changing the open chat's model.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { GatewayConfig } from '@agw/types';
import { MODEL_CHOICE_MANAGED_TEXT } from '@agw/agent-core';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { SessionRepository } from '../../db/repositories/session.js';
import { changeWebModel, checkExpectedModel, readWebModelState, withModelChoice, type WebModelDeps } from '../webchat-model.js';
import type { SessionRow } from '../../db/repositories/session.js';

const PRIMARY = 'anthropic/claude-sonnet-4-6';
const OTHER = 'openai/gpt-5';
const OWNER = 'u-owner';

let db: TestDb;
let sessions: SessionRepository;

function config(force?: string): GatewayConfig {
  return {
    model: { primary: PRIMARY, fallbackChain: [OTHER] },
    agent: { timezone: 'UTC', ...(force ? { routing: { enabled: true, forceModel: force } } : {}) },
    session: { idleMinutes: 0, resetHour: 0 },
    providers: {},
  } as unknown as GatewayConfig;
}

function deps(cfg = config(), available = (p: string) => p === 'anthropic' || p === 'openai'): WebModelDeps {
  return { config: cfg, sessions, tenantId: 'test-tenant', isProviderAvailable: available, roleOf: async () => 'admin' };
}

const caller = (over: Partial<{ clientId: string; signedIn: boolean; boundSessionKey: string | null }> = {}) => ({
  clientId: OWNER, signedIn: true, boundSessionKey: 'main', ...over,
});

async function startChat(metadata: Record<string, unknown> = {}, userId: string | undefined = OWNER): Promise<string> {
  const row = await sessions.create({ id: 's1', tenantId: 'test-tenant', userId, channel: 'web', chatId: `web:${OWNER}:main`, metadata });
  return row.id;
}

async function storedChoice(): Promise<unknown> {
  const row = await sessions.getById('s1');
  return JSON.parse(row?.metadata || '{}').model_override;
}

beforeEach(async () => {
  db = createTestDb();
  sessions = new SessionRepository(db as never);
  await db.run(`INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES (?, 'test-tenant', 'o', 'user', 'h', 1, 0)`, [OWNER]);
});

afterEach(() => db.close?.());

describe('readWebModelState', () => {
  it('offers nothing for a chat the connection cannot write to', async () => {
    const state = await readWebModelState(deps(), caller({ boundSessionKey: null }), 'main');

    expect(state.available).toBe(false);
  });

  it('offers nothing for a key other than the open one', async () => {
    const state = await readWebModelState(deps(), caller(), 'other');

    expect(state.available).toBe(false);
  });

  it('reports a chat not started yet, on Auto, changeable', async () => {
    const state = await readWebModelState(deps(), caller(), 'main');

    expect(state).toMatchObject({ available: true, sessionId: null, canChange: true, selection: { source: 'auto' } });
  });

  it('reports the started chat\'s stored choice', async () => {
    await startChat({ model_override: OTHER });

    const state = await readWebModelState(deps(), caller(), 'main');

    expect(state).toMatchObject({ sessionId: 's1', selection: { source: 'session', model: OTHER } });
  });

  it('marks options whose provider has no credentials', async () => {
    const state = await readWebModelState(deps(config(), (p) => p === 'anthropic'), caller(), 'main');

    expect(state.available && state.options).toEqual([{ id: PRIMARY, available: true }, { id: OTHER, available: false }]);
  });

  it('reports a model fixed by the administrator', async () => {
    const state = await readWebModelState(deps(config(OTHER)), caller(), 'main');

    expect(state).toMatchObject({ forced: OTHER, canChange: false, options: [], selection: { source: 'forced', model: OTHER } });
  });

  it('does not let the shared gateway token change the model', async () => {
    const state = await readWebModelState(deps(), caller({ signedIn: false }), 'main');

    expect(state.available && state.canChange).toBe(false);
  });
});

describe('changeWebModel', () => {
  it('stores a choice for a started chat', async () => {
    await startChat();

    const change = await changeWebModel(deps(), caller(), 'main', OTHER, 's1');

    expect([change.refused, await storedChoice()]).toEqual([false, OTHER]);
  });

  it('clears the choice with auto', async () => {
    await startChat({ model_override: OTHER });

    await changeWebModel(deps(), caller(), 'main', 'auto', 's1');

    expect(await storedChoice()).toBeUndefined();
  });

  it('refuses a model whose provider has no credentials and keeps the stored choice', async () => {
    await startChat({ model_override: PRIMARY });

    const change = await changeWebModel(deps(config(), (p) => p === 'anthropic'), caller(), 'main', OTHER, 's1');

    expect([change.refused, await storedChoice()]).toEqual([true, PRIMARY]);
  });

  it('refuses a change to a chat owned by another account', async () => {
    await db.run(`INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES ('u-other', 'test-tenant', 'x', 'user', 'h2', 1, 0)`);
    await startChat({}, 'u-other');

    const change = await changeWebModel(deps(), caller(), 'main', OTHER, 's1');

    expect([change.refused, await storedChoice()]).toEqual([true, undefined]);
  });

  it('refuses while the administrator fixes the model', async () => {
    await startChat();

    const change = await changeWebModel(deps(config(PRIMARY)), caller(), 'main', OTHER, 's1');

    expect([change.refused, await storedChoice()]).toEqual([true, undefined]);
  });

  it('keeps a not-started chat\'s choice with the browser', async () => {
    const change = await changeWebModel(deps(), caller(), 'main', OTHER, 's1');

    expect([change.refused, (await sessions.findByChat('test-tenant', 'web', `web:${OWNER}:main`)) ?? null]).toEqual([true, null]);
  });

  it('refuses a key other than the open one', async () => {
    await startChat();

    const change = await changeWebModel(deps(), caller({ boundSessionKey: 'other' }), 'main', OTHER, 's1');

    expect([change.refused, await storedChoice()]).toEqual([true, undefined]);
  });
});

describe('the model choice setting', () => {
  const asUser = (): WebModelDeps => ({ ...deps(), roleOf: async () => 'user' });

  it('gives an owner who may not choose no picker and no list of models', async () => {
    const state = await readWebModelState(asUser(), caller(), 'main');

    expect(state).toMatchObject({ available: true, canChange: false, managed: true, options: [] });
  });

  it('reports the owner\'s saved choice as paused', async () => {
    await startChat({ model_override: OTHER });

    const state = await readWebModelState(asUser(), caller(), 'main');

    expect(state).toMatchObject({ selection: { source: 'auto', pausedOverride: OTHER } });
  });

  it('refuses a change from an owner who may not choose and keeps the saved choice', async () => {
    await startChat({ model_override: OTHER });

    const change = await changeWebModel(asUser(), caller(), 'main', 'auto', 's1');

    expect([change.refused, change.message, await storedChoice()]).toEqual([true, MODEL_CHOICE_MANAGED_TEXT, OTHER]);
  });

  it('gives a deactivated account no picker', async () => {
    const state = await readWebModelState({ ...deps(), roleOf: async () => null }, caller(), 'main');

    expect(state).toMatchObject({ managed: true, canChange: false });
  });
});

describe('changeWebModel on another session', () => {
  it('refuses a change aimed at a session that has been replaced', async () => {
    await startChat();

    const change = await changeWebModel(deps(), caller(), 'main', OTHER, 'older-session');

    expect([change.refused, await storedChoice()]).toEqual([true, undefined]);
  });
});

describe('a row in the caller\'s namespace owned by another account', () => {
  beforeEach(async () => {
    await db.run(`INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES ('u-other', 'test-tenant', 'x', 'user', 'h2', 1, 0)`);
    await startChat({ model_override: OTHER }, 'u-other');
  });

  it('shows nothing of it', async () => {
    const state = await readWebModelState(deps(), caller(), 'main');

    expect(state).toEqual({ sessionKey: 'main', available: false });
  });

  it('reveals nothing of it when a change is refused', async () => {
    const change = await changeWebModel(deps(), caller(), 'main', PRIMARY, 's1');

    expect([change.refused, change.state]).toEqual([true, { sessionKey: 'main', available: false }]);
  });
});

const ROW = (metadata: Record<string, unknown> = {}) => ({ id: 's1', user_id: OWNER, metadata: JSON.stringify(metadata) }) as unknown as SessionRow;
const available = (p: string) => p === 'anthropic' || p === 'openai';
const ME = { id: OWNER, mayChoose: true };
const shown = (model: string, sessionId: string | null = 's1') => ({ model, sessionId });

describe('checkExpectedModel', () => {
  it('runs a turn that carries no shown model', () => {
    expect(checkExpectedModel(undefined, ROW({ model_override: OTHER }), ME, config(), available)).toEqual({ ok: true });
  });

  it('runs when the chat uses the shown model', () => {
    expect(checkExpectedModel(shown(OTHER), ROW({ model_override: OTHER }), ME, config(), available)).toEqual({ ok: true });
  });

  it('refuses when the chat\'s model changed elsewhere', () => {
    expect(checkExpectedModel(shown(PRIMARY), ROW({ model_override: OTHER }), ME, config(), available)).toEqual({ ok: false });
  });

  it('refuses a shown model when the chat is on Auto', () => {
    expect(checkExpectedModel(shown(OTHER), ROW(), ME, config(), available)).toEqual({ ok: false });
  });

  it('treats an unavailable stored choice as Auto, as the picker shows it', () => {
    expect(checkExpectedModel(shown('auto'), ROW({ model_override: OTHER }), ME, config(), (p) => p === 'anthropic')).toEqual({ ok: true });
  });

  it('lets the administrator\'s force model apply whatever was shown', () => {
    expect(checkExpectedModel(shown(OTHER), ROW(), ME, config(PRIMARY), available)).toEqual({ ok: true });
  });

  it('stores the shown model on the session a first message creates', () => {
    expect(checkExpectedModel(shown(OTHER, null), null, ME, config(), available)).toEqual({ ok: true, store: OTHER });
  });

  it('starts a new session on Auto when Auto was shown', () => {
    expect(checkExpectedModel(shown('auto', null), null, ME, config(), available)).toEqual({ ok: true });
  });

  it('refuses a first message whose shown model lost its provider meanwhile', () => {
    expect(checkExpectedModel(shown(OTHER, null), null, ME, config(), (p) => p === 'anthropic')).toEqual({ ok: false });
  });

  it('refuses a shown model for a session with no owner', () => {
    expect(checkExpectedModel(shown(OTHER, null), null, { id: undefined, mayChoose: true }, config(), available)).toEqual({ ok: false });
  });

  it('does not carry a choice shown for a session that has since expired', () => {
    expect(checkExpectedModel(shown(OTHER, 's-expired'), null, ME, config(), available)).toEqual({ ok: false });
  });

  it('refuses to store a shown model for an owner the setting does not let choose', () => {
    expect(checkExpectedModel(shown(OTHER, null), null, { id: OWNER, mayChoose: false }, config(), available)).toEqual({ ok: false });
  });

  it('treats a choice the owner may no longer make as Auto', () => {
    expect(checkExpectedModel(shown('auto'), ROW({ model_override: OTHER }), { id: OWNER, mayChoose: false }, config(), available)).toEqual({ ok: true });
  });

  it('merges the stored choice into new-session metadata', () => {
    expect(withModelChoice({ scope: 'x' }, OTHER)).toEqual({ scope: 'x', model_override: OTHER, model_override_confirmed: OTHER });
  });
});
