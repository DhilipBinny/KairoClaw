/**
 * A conversation's `/model` choice decides its model, below an administrator's
 * force model and a one-message inline tier, and commands never pay for routing.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import os from 'node:os';
import { runAgent, type AgentContext } from '../loop.js';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import type { InboundMessage, GatewayConfig, ProviderResponse } from '@agw/types';

const PRIMARY = 'anthropic/claude-sonnet-4-20250514';
const FAST = 'anthropic/claude-haiku-4-5-20251001';
const POWERFUL = 'anthropic/claude-opus-4-6';
const FALLBACK = 'openai/gpt-5';
const DONE = { text: 'done', usage: { inputTokens: 1, outputTokens: 1 } } as unknown as ProviderResponse;
const OWNER = { id: 'u-owner', role: 'user', elevated: false };
const ADMIN = { id: 'u-admin', role: 'admin', elevated: false };

let db: TestDb;
let sessionId: string;

beforeEach(async () => {
  db = createTestDb();
  sessionId = `s-${Math.random().toString(36).slice(2)}`;
  await db.run(`INSERT INTO sessions (id, tenant_id, channel, model) VALUES (?, 'test-tenant', 'telegram', ?)`, [sessionId, PRIMARY]);
});

afterEach(() => db.close?.());

function makeConfig(routing: Record<string, unknown> | null): GatewayConfig {
  return {
    model: { primary: PRIMARY, fallback: '', fallbackChain: [FALLBACK] },
    agent: {
      name: 'Test', workspace: os.tmpdir(), maxToolRounds: 5,
      compactionThreshold: 0.75, softCompactionThreshold: 0.5, keepRecentMessages: 10,
      sessionMemory: { enabled: false },
      // These tests cover what a choice does; who may choose is covered in model-choice-policy.test.ts.
      modelChoice: 'all',
      ...(routing ? { routing: { enabled: true, fastModel: FAST, powerfulModel: POWERFUL, llmClassifier: false, shortMessageThreshold: 50, ...routing } } : {}),
    },
    gateway: { port: 3000, host: '0.0.0.0', token: '' },
    providers: {},
  } as unknown as GatewayConfig;
}

const ROUTED = makeConfig({});
const FIXED = makeConfig(null);

async function setOverride(model: string): Promise<void> {
  await db.run('UPDATE sessions SET metadata = ? WHERE id = ?', [JSON.stringify({ model_override: model, title: 'keep' }), sessionId]);
}

async function metadata(): Promise<Record<string, unknown>> {
  const row = await db.get<{ metadata: string | null }>('SELECT metadata FROM sessions WHERE id = ?', [sessionId]);
  return JSON.parse(row?.metadata || '{}') as Record<string, unknown>;
}

interface TurnOptions {
  config?: GatewayConfig;
  chat?: Partial<InboundMessage>;
  extra?: Partial<AgentContext>;
  available?: (prefix: string) => boolean;
}

async function turn(text: string, callLLM: AgentContext['callLLM'], opts: TurnOptions = {}) {
  const session = (await db.get<AgentContext['session']>('SELECT * FROM sessions WHERE id = ?', [sessionId]))!;
  const inbound = { text, channel: 'telegram', chatId: 'telegram:1', chatType: 'private', ...opts.chat } as InboundMessage;
  return runAgent(inbound, {}, {
    db: db as never, config: opts.config ?? ROUTED, session, tenantId: 'test-tenant', ephemeral: false, tools: [], callLLM,
    userId: OWNER.id, user: OWNER,
    isProviderAvailable: opts.available ?? ((prefix: string) => prefix === 'anthropic' || prefix === 'openai'),
    ...opts.extra,
  } as AgentContext);
}

const modelOf = (callLLM: ReturnType<typeof vi.fn>, call = 0) => (callLLM.mock.calls[call]![0] as { model: string }).model;
const textOf = (callLLM: ReturnType<typeof vi.fn>) => JSON.stringify((callLLM.mock.calls[0]![0] as { messages: unknown }).messages);

describe('a conversation model choice', () => {
  it('is used for an ordinary turn when routing is off', async () => {
    await setOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', callLLM, { config: FIXED });

    expect(modelOf(callLLM)).toBe(FALLBACK);
  });

  it('is used instead of the router when routing is on', async () => {
    await setOverride(POWERFUL);
    const callLLM = vi.fn(async () => DONE);

    await turn('thanks', callLLM);

    expect(modelOf(callLLM)).toBe(POWERFUL);
  });

  it('gives way to an inline tier for that one message, which is stripped', async () => {
    await setOverride(FAST);
    const callLLM = vi.fn(async () => DONE);

    await turn('@opus plan the migration', callLLM);

    expect([modelOf(callLLM), textOf(callLLM).includes('@opus')]).toEqual([POWERFUL, false]);
  });

  it('strips an inline tier written after leading spaces', async () => {
    const callLLM = vi.fn(async () => DONE);

    await turn('  @opus plan the migration', callLLM);

    expect([modelOf(callLLM), textOf(callLLM).includes('@opus')]).toEqual([POWERFUL, false]);
  });

  it('gives way to the administrator force model', async () => {
    await setOverride(FAST);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', callLLM, { config: makeConfig({ forceModel: FALLBACK }) });

    expect(modelOf(callLLM)).toBe(FALLBACK);
  });

  it('gives way to a model pinned by internal work', async () => {
    await setOverride(FAST);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', callLLM, { extra: { model: PRIMARY } });

    expect(modelOf(callLLM)).toBe(PRIMARY);
  });

  it('falls back to Auto and stays stored when no longer configured', async () => {
    await setOverride('anthropic/retired-model');
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', callLLM, { config: FIXED });

    expect([modelOf(callLLM), (await metadata()).model_override]).toEqual([PRIMARY, 'anthropic/retired-model']);
  });

  it('falls back to Auto while its provider has no credentials', async () => {
    await setOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', callLLM, { config: FIXED, available: (p) => p === 'anthropic' });

    expect(modelOf(callLLM)).toBe(PRIMARY);
  });
});

describe('/model', () => {
  it('applies a switch to the next turn and keeps other metadata', async () => {
    await db.run('UPDATE sessions SET metadata = ? WHERE id = ?', [JSON.stringify({ title: 'keep' }), sessionId]);
    const callLLM = vi.fn(async () => DONE);
    await turn(`/model ${FALLBACK}`, callLLM);

    await turn('summarize the quarterly report please', callLLM, { config: FIXED });

    expect([modelOf(callLLM), (await metadata()).title]).toEqual([FALLBACK, 'keep']);
  });

  it('returns the conversation to routing with auto', async () => {
    await setOverride(POWERFUL);
    const callLLM = vi.fn(async () => DONE);
    await turn('/model auto', callLLM);

    await turn('thanks', callLLM);

    expect([modelOf(callLLM), 'model_override' in (await metadata())]).toEqual([FAST, false]);
  });

  it('does not call a model, even with the classifier on', async () => {
    const callLLM = vi.fn(async () => DONE);

    await turn('/model', callLLM, { config: makeConfig({ llmClassifier: true }) });

    expect(callLLM).not.toHaveBeenCalled();
  });

  it('drops the routed tier, so a following "yes" does not inherit it', async () => {
    const callLLM = vi.fn(async () => DONE);
    await turn('design a data pipeline for invoices', callLLM, { config: makeConfig({ opusPatterns: ['^design '] }) });
    await turn(`/model ${FAST}`, callLLM);
    await turn('/model auto', callLLM);

    await turn('yes', callLLM);

    expect(modelOf(callLLM, 1)).toBe(FAST);
  });

  it('is refused for an unlinked sender and leaves the choice unchanged', async () => {
    const callLLM = vi.fn(async () => DONE);

    const result = await turn(`/model ${FALLBACK}`, callLLM, { extra: { userId: undefined, user: { id: 'anonymous', role: 'user', elevated: false } } });

    expect([result.text?.startsWith('Only the chat owner'), 'model_override' in (await metadata())]).toEqual([true, false]);
  });

  it('is refused for a group member who is not an admin', async () => {
    const callLLM = vi.fn(async () => DONE);

    await turn(`/model ${FALLBACK}`, callLLM, {
      chat: { chatId: 'telegram:-100123', chatType: 'group' }, extra: { userId: undefined, user: OWNER },
    });

    expect('model_override' in (await metadata())).toBe(false);
  });

  it('is accepted from a linked admin in a group', async () => {
    const callLLM = vi.fn(async () => DONE);

    await turn(`/model ${FALLBACK}`, callLLM, {
      chat: { chatId: 'telegram:-100123', chatType: 'group' }, extra: { userId: undefined, user: ADMIN },
    });

    expect((await metadata()).model_override).toBe(FALLBACK);
  });
});

describe('an inline tier in front of a command', () => {
  it('still runs /reset, which clears the history without a model call', async () => {
    await db.run(`INSERT INTO messages (tenant_id, session_id, role, content) VALUES ('test-tenant', ?, 'user', 'old')`, [sessionId]);
    const callLLM = vi.fn(async () => DONE);

    await turn('@opus /reset', callLLM);

    const count = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?', [sessionId]);
    expect([count?.n, callLLM.mock.calls.length]).toEqual([0, 0]);
  });

  it('still runs /model auto', async () => {
    await setOverride(FALLBACK);

    await turn('@haiku /model auto', vi.fn(async () => DONE));

    expect('model_override' in (await metadata())).toBe(false);
  });

  it.each([['@opus'], ['@opus   ']])('makes no model call for a bare tier %j', async (text) => {
    const callLLM = vi.fn(async () => DONE);

    await turn(text, callLLM);

    expect(callLLM).not.toHaveBeenCalled();
  });
});

describe('a relinked sender', () => {
  beforeEach(async () => {
    for (const id of ['u-previous', OWNER.id]) {
      await db.run(`INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES (?, 'test-tenant', ?, 'user', ?, 1, 0)`, [id, id, `hash-${id}`]);
    }
    await db.run('UPDATE sessions SET user_id = ?, metadata = ? WHERE id = ?', ['u-previous', JSON.stringify({ model_override: FALLBACK }), sessionId]);
  });

  it('does not get the previous account\'s model choice', async () => {
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', callLLM, { config: FIXED });

    expect(modelOf(callLLM)).toBe(PRIMARY);
  });

  it('cannot change the previous account\'s stored choice', async () => {
    await turn('/model auto', vi.fn(async () => DONE));

    expect((await metadata()).model_override).toBe(FALLBACK);
  });

  it('keeps the choice for the account that owns the chat', async () => {
    await db.run('UPDATE sessions SET user_id = ? WHERE id = ?', [OWNER.id, sessionId]);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', callLLM, { config: FIXED });

    expect(modelOf(callLLM)).toBe(FALLBACK);
  });
});

describe('the returned model', () => {
  it('names the model that answered after failover', async () => {
    const callLLM = vi.fn(async () => ({ ...DONE, servedModel: FALLBACK }) as ProviderResponse);

    const result = await turn('summarize the quarterly report please', callLLM, { config: FIXED });

    expect(result.model).toBe(FALLBACK);
  });
});

describe('a model named by the API request', () => {
  it('outranks the chat\'s stored choice', async () => {
    await setOverride(PRIMARY);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', callLLM, { config: FIXED, chat: { requestedModel: FALLBACK } });

    expect(modelOf(callLLM)).toBe(FALLBACK);
  });

  it('outranks an inline tier, whose prefix is removed from the text', async () => {
    const callLLM = vi.fn(async () => DONE);

    await turn('@opus summarize the quarterly report please', callLLM, { chat: { requestedModel: FALLBACK } });

    expect([modelOf(callLLM), textOf(callLLM).includes('@opus')]).toEqual([FALLBACK, false]);
  });

  it('is refused, with no model call, when it differs from the administrator\'s force model', async () => {
    const callLLM = vi.fn(async () => DONE);

    const result = await turn('summarize the quarterly report please', callLLM, { config: makeConfig({ forceModel: POWERFUL }), chat: { requestedModel: FALLBACK } });

    expect([result.error, callLLM.mock.calls.length]).toEqual([true, 0]);
  });

  it('runs when it names the administrator\'s force model', async () => {
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', callLLM, { config: makeConfig({ forceModel: POWERFUL }), chat: { requestedModel: POWERFUL } });

    expect(modelOf(callLLM)).toBe(POWERFUL);
  });

  it('refuses the turn, with no model call, when its provider became unavailable after the request was accepted', async () => {
    const callLLM = vi.fn(async () => DONE);

    const result = await turn('@opus hello there friend', callLLM, { chat: { requestedModel: FALLBACK }, available: (p) => p === 'anthropic' });

    expect([result.error, callLLM.mock.calls.length]).toEqual([true, 0]);
  });

  it('refuses rather than falling back to the chat\'s stored choice', async () => {
    await setOverride(PRIMARY);
    const callLLM = vi.fn(async () => DONE);

    const result = await turn('summarize the quarterly report please', callLLM, { config: FIXED, chat: { requestedModel: FALLBACK }, available: (p) => p === 'anthropic' });

    expect([result.error, callLLM.mock.calls.length]).toEqual([true, 0]);
  });

  it('does not change the chat\'s stored choice', async () => {
    await setOverride(PRIMARY);

    await turn('summarize the quarterly report please', vi.fn(async () => DONE), { config: FIXED, chat: { requestedModel: FALLBACK } });

    expect((await metadata()).model_override).toBe(PRIMARY);
  });
});
