/**
 * `agent.modelChoice` decides who may choose a chat's model: nobody, admins
 * only (the default) or admins and users. A stored choice its owner may no
 * longer make is paused, not deleted.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import os from 'node:os';
import { MODEL_CHOICE_MANAGED_TEXT } from '@agw/agent-core';
import { runAgent, type AgentContext } from '../loop.js';
import { explicitModelChoiceRefusal } from '../private-actor.js';
import { routingMemoryKey, routingTierMemory } from '../routing-memory.js';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import type { InboundMessage, GatewayConfig, ModelChoiceMode, ProviderResponse } from '@agw/types';

const PRIMARY = 'anthropic/claude-sonnet-4-20250514';
const FAST = 'anthropic/claude-haiku-4-5-20251001';
const POWERFUL = 'anthropic/claude-opus-4-6';
const FALLBACK = 'openai/gpt-5';
const DONE = { text: 'done', usage: { inputTokens: 1, outputTokens: 1 } } as unknown as ProviderResponse;
const USER = { id: 'u-user', role: 'user', elevated: false };
const ADMIN = { id: 'u-admin', role: 'admin', elevated: false };
const VIEWER = { id: 'u-viewer', role: 'viewer', elevated: false };
const GROUP = { chatId: 'telegram:-100123', chatType: 'group' as const };

let db: TestDb;
let sessionId: string;

beforeEach(async () => {
  db = createTestDb();
  sessionId = `s-${Math.random().toString(36).slice(2)}`;
  await db.run(`INSERT INTO sessions (id, tenant_id, channel, model) VALUES (?, 'test-tenant', 'telegram', ?)`, [sessionId, PRIMARY]);
});

afterEach(() => db.close?.());

function config(modelChoice: ModelChoiceMode | undefined, routing = false): GatewayConfig {
  return {
    model: { primary: PRIMARY, fallback: '', fallbackChain: [FALLBACK] },
    agent: {
      name: 'Test', workspace: os.tmpdir(), maxToolRounds: 5,
      compactionThreshold: 0.75, softCompactionThreshold: 0.5, keepRecentMessages: 10,
      sessionMemory: { enabled: false },
      ...(modelChoice ? { modelChoice } : {}),
      ...(routing ? { routing: { enabled: true, fastModel: FAST, powerfulModel: POWERFUL, llmClassifier: false, shortMessageThreshold: 50 } } : {}),
    },
    gateway: { port: 3000, host: '0.0.0.0', token: '' },
    providers: {},
  } as unknown as GatewayConfig;
}

async function setOverride(model: string): Promise<void> {
  await db.run('UPDATE sessions SET metadata = ? WHERE id = ?', [JSON.stringify({ model_override: model }), sessionId]);
}

/** A choice saved under the current rules (by /model or the web picker), as opposed to an older unmarked one. */
async function setConfirmedOverride(model: string): Promise<void> {
  await db.run('UPDATE sessions SET metadata = ? WHERE id = ?', [JSON.stringify({ model_override: model, model_override_confirmed: model }), sessionId]);
}

async function storedMetadata(): Promise<Record<string, unknown>> {
  const row = await db.get<{ metadata: string | null }>('SELECT metadata FROM sessions WHERE id = ?', [sessionId]);
  return JSON.parse(row?.metadata || '{}') as Record<string, unknown>;
}

async function storedChoice(): Promise<unknown> {
  const row = await db.get<{ metadata: string | null }>('SELECT metadata FROM sessions WHERE id = ?', [sessionId]);
  return (JSON.parse(row?.metadata || '{}') as Record<string, unknown>).model_override;
}

interface TurnOptions { user?: typeof USER; chat?: Partial<InboundMessage>; userId?: string | null }

async function turn(text: string, cfg: GatewayConfig, callLLM: AgentContext['callLLM'], opts: TurnOptions = {}) {
  const session = (await db.get<AgentContext['session']>('SELECT * FROM sessions WHERE id = ?', [sessionId]))!;
  const user = opts.user ?? USER;
  const inbound = { text, channel: 'telegram', chatId: 'telegram:1', chatType: 'private', ...opts.chat } as InboundMessage;
  const isGroup = inbound.chatType === 'group';
  return runAgent(inbound, {}, {
    db: db as never, config: cfg, session, tenantId: 'test-tenant', ephemeral: false, tools: [], callLLM,
    userId: isGroup || opts.userId === null ? undefined : (opts.userId ?? user.id), user,
    isProviderAvailable: (prefix: string) => prefix === 'anthropic' || prefix === 'openai',
  } as AgentContext);
}

const modelOf = (callLLM: ReturnType<typeof vi.fn>) => (callLLM.mock.calls[0]![0] as { model: string }).model;
const modelOf2 = (callLLM: ReturnType<typeof vi.fn>, call: number) => (callLLM.mock.calls[call]![0] as { model: string }).model;

describe('a stored choice', () => {
  it('applies for an admin owner by default', async () => {
    await setOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', config(undefined), callLLM, { user: ADMIN });

    expect(modelOf(callLLM)).toBe(FALLBACK);
  });

  it('is paused for a user owner when only admins may choose, and stays stored', async () => {
    await setOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', config('admin_only'), callLLM);

    expect([modelOf(callLLM), await storedChoice()]).toEqual([PRIMARY, FALLBACK]);
  });

  it('applies again once users may choose', async () => {
    await setOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', config('all'), callLLM);

    expect(modelOf(callLLM)).toBe(FALLBACK);
  });

  it('is paused even for an admin when choice is off', async () => {
    await setOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', config('off'), callLLM, { user: ADMIN });

    expect(modelOf(callLLM)).toBe(PRIMARY);
  });

  it('of another account never applies to a relinked sender', async () => {
    await setOverride(FALLBACK);
    await db.run(`INSERT INTO users (id, tenant_id, name, role) VALUES ('u-someone-else', 'test-tenant', 'Other', 'user')`);
    await db.run('UPDATE sessions SET user_id = ? WHERE id = ?', ['u-someone-else', sessionId]);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', config('all'), callLLM);

    expect(modelOf(callLLM)).toBe(PRIMARY);
  });

  it('never applies for a viewer', async () => {
    await setOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', config('all'), callLLM, { user: VIEWER });

    expect(modelOf(callLLM)).toBe(PRIMARY);
  });

  it('set for a group applies to every member while choice is on', async () => {
    await setConfirmedOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', config('admin_only'), callLLM, { chat: GROUP });

    expect(modelOf(callLLM)).toBe(FALLBACK);
  });

  it('set for a group is paused when choice is off', async () => {
    await setConfirmedOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', config('off'), callLLM, { chat: GROUP, user: ADMIN });

    expect(modelOf(callLLM)).toBe(PRIMARY);
  });

  it('is reported as paused by /status', async () => {
    await setOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    const result = await turn('/status', config('admin_only'), callLLM);

    expect(result.text).toContain('paused by the workspace');
  });
});

describe('/model under the setting', () => {
  it('refuses a user\'s change when only admins may choose, and stores nothing', async () => {
    const callLLM = vi.fn(async () => DONE);

    const result = await turn(`/model ${FALLBACK}`, config('admin_only'), callLLM);

    expect([result.text, await storedChoice()]).toEqual([MODEL_CHOICE_MANAGED_TEXT, undefined]);
  });

  it('shows a user the current model without the choices', async () => {
    const callLLM = vi.fn(async () => DONE);

    const result = await turn('/model', config('admin_only'), callLLM);

    expect([result.text?.startsWith('Current model:'), result.text?.includes('Available')]).toEqual([true, false]);
  });

  it('lets an admin change their chat\'s model by default', async () => {
    const callLLM = vi.fn(async () => DONE);

    await turn(`/model ${FALLBACK}`, config(undefined), callLLM, { user: ADMIN });

    expect(await storedChoice()).toBe(FALLBACK);
  });

  it('refuses an admin when choice is off', async () => {
    const callLLM = vi.fn(async () => DONE);

    const result = await turn(`/model ${FALLBACK}`, config('off'), callLLM, { user: ADMIN });

    expect([result.text, await storedChoice()]).toEqual([MODEL_CHOICE_MANAGED_TEXT, undefined]);
  });

  it('refuses an unlinked sender even when users may choose', async () => {
    const callLLM = vi.fn(async () => DONE);

    const result = await turn(`/model ${FALLBACK}`, config('all'), callLLM, { user: { id: 'anonymous', role: 'user', elevated: false }, userId: null });

    expect([result.text?.startsWith('Only the chat owner'), await storedChoice()]).toEqual([true, undefined]);
  });

  it('refuses a viewer even when users may choose', async () => {
    const callLLM = vi.fn(async () => DONE);

    const result = await turn(`/model ${FALLBACK}`, config('all'), callLLM, { user: VIEWER });

    expect(result.text).toBe(MODEL_CHOICE_MANAGED_TEXT);
  });

  it('refuses a user\'s change in a group even when users may choose', async () => {
    const callLLM = vi.fn(async () => DONE);

    await turn(`/model ${FALLBACK}`, config('all'), callLLM, { chat: GROUP });

    expect(await storedChoice()).toBeUndefined();
  });
});

describe('an inline tier under the setting', () => {
  it('is refused for a user when only admins may choose, with no model call', async () => {
    const callLLM = vi.fn(async () => DONE);

    const result = await turn('@opus summarize the quarterly report please', config('admin_only', true), callLLM);

    expect([result.text, callLLM.mock.calls.length]).toEqual([MODEL_CHOICE_MANAGED_TEXT, 0]);
  });

  it('is used for an admin by default', async () => {
    const callLLM = vi.fn(async () => DONE);

    await turn('@opus summarize the quarterly report please', config(undefined, true), callLLM, { user: ADMIN });

    expect(modelOf(callLLM)).toBe(POWERFUL);
  });

  it('is refused for an unlinked sender even when users may choose', async () => {
    const callLLM = vi.fn(async () => DONE);

    const result = await turn('@opus summarize the quarterly report please', config('all', true), callLLM, { user: { id: 'anonymous', role: 'user', elevated: false }, userId: null });

    expect([result.text, callLLM.mock.calls.length]).toEqual([MODEL_CHOICE_MANAGED_TEXT, 0]);
  });

  it('is read as plain text while routing is off', async () => {
    const callLLM = vi.fn(async () => DONE);

    await turn('@opus summarize the quarterly report please', config('off'), callLLM);

    expect(modelOf(callLLM)).toBe(PRIMARY);
  });

  it('is kept for the system\'s own scheduled jobs', async () => {
    const callLLM = vi.fn(async () => DONE);

    await turn('@opus summarize the quarterly report please', config('off', true), callLLM, {
      chat: { channel: 'internal', chatId: 'cron:job' }, user: { id: 'system', role: 'admin', elevated: true }, userId: null,
    });

    expect(modelOf(callLLM)).toBe(POWERFUL);
  });

  it('is refused in a user\'s own scheduled job when their role may not choose, with no model call', async () => {
    const callLLM = vi.fn(async () => DONE);

    const result = await turn('@opus summarize the quarterly report please', config('admin_only', true), callLLM, {
      chat: { channel: 'internal', chatId: 'cron:job' },
    });

    expect([result.text, callLLM.mock.calls.length]).toEqual([MODEL_CHOICE_MANAGED_TEXT, 0]);
  });

  it('is kept in an admin\'s own scheduled job', async () => {
    const callLLM = vi.fn(async () => DONE);

    await turn('@opus summarize the quarterly report please', config('admin_only', true), callLLM, {
      chat: { channel: 'internal', chatId: 'cron:job' }, user: ADMIN,
    });

    expect(modelOf(callLLM)).toBe(POWERFUL);
  });
});

describe('a model named by an API request under the setting', () => {
  it('is refused for a user when only admins may choose, with no model call', async () => {
    const callLLM = vi.fn(async () => DONE);

    const result = await turn('summarize the quarterly report please', config('admin_only'), callLLM, { chat: { channel: 'api', chatId: 'api:u-user', requestedModel: FALLBACK } });

    expect([result.error, callLLM.mock.calls.length]).toEqual([true, 0]);
  });
});

describe('the tier a turn leaves for the next one', () => {
  it('is not stored by a turn still running when the setting changed', async () => {
    let finish!: (r: ProviderResponse) => void;
    const callLLM = vi.fn(() => new Promise<ProviderResponse>((r) => { finish = r; }));
    const running = turn('@opus summarize the quarterly report please', config(undefined, true), callLLM, { user: ADMIN });
    await vi.waitFor(() => expect(callLLM).toHaveBeenCalled());

    routingTierMemory.clearAll();
    finish(DONE);
    await running;

    expect(routingTierMemory.get(routingMemoryKey('test-tenant', sessionId))).toBeUndefined();
  });

  it('stays an inline tier when a short reply carries it on', async () => {
    const callLLM = vi.fn(async () => DONE);
    await turn('@opus summarize the quarterly report please', config('all', true), callLLM);
    await turn('yes', config('all', true), callLLM);

    await turn('yes', config('admin_only', true), callLLM);

    expect([modelOf2(callLLM, 1), modelOf2(callLLM, 2) === POWERFUL]).toEqual([POWERFUL, false]);
  });

  it('is not inherited by a short reply once its sender may not choose', async () => {
    const callLLM = vi.fn(async () => DONE);
    await turn('@opus summarize the quarterly report please', config('all', true), callLLM);

    await turn('yes', config('admin_only', true), callLLM);

    expect(modelOf2(callLLM, 1)).not.toBe(POWERFUL);
  });
});

describe('explicitModelChoiceRefusal', () => {
  const routed = config('admin_only', true);
  const internal = { channel: 'internal', chatId: 'cron:job', chatType: 'private' as const, text: '@opus go' };

  it('lets an ownerless system job ask for a tier', () => {
    expect(explicitModelChoiceRefusal(routed, { user: { id: 'system', role: 'admin' } }, internal)).toBeNull();
  });

  it('refuses a user-owned job\'s tier when the owner\'s role may not choose', () => {
    expect(explicitModelChoiceRefusal(routed, { userId: USER.id, user: USER }, internal)).toBe(MODEL_CHOICE_MANAGED_TEXT);
  });

  it('never treats a model pinned by internal work as a choice', () => {
    expect(explicitModelChoiceRefusal(routed, { userId: USER.id, user: USER }, internal, PRIMARY)).toBeNull();
  });

  it('ignores text that carries no choice', () => {
    expect(explicitModelChoiceRefusal(routed, { userId: USER.id, user: USER }, { ...internal, channel: 'telegram', chatId: 'telegram:1', text: 'hello' })).toBeNull();
  });
});

describe('a group choice saved before the model choice setting existed', () => {
  const WHATSAPP_GROUP = { channel: 'whatsapp', chatId: 'whatsapp:120363@g.us', chatType: 'group' as const };

  it('is ignored under the default setting', async () => {
    await setOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', config(undefined), callLLM, { chat: GROUP });

    expect(modelOf(callLLM)).toBe(PRIMARY);
  });

  it('is ignored even when users may choose', async () => {
    await setOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', config('all'), callLLM, { chat: GROUP });

    expect(modelOf(callLLM)).toBe(PRIMARY);
  });

  it('is ignored in a WhatsApp group too', async () => {
    await setOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    await turn('summarize the quarterly report please', config('all'), callLLM, { chat: WHATSAPP_GROUP });

    expect(modelOf(callLLM)).toBe(PRIMARY);
  });

  it('is not reported by /status', async () => {
    await setOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    const result = await turn('/status', config('admin_only'), callLLM, { chat: GROUP, user: ADMIN });

    expect(result.text).not.toContain(FALLBACK);
  });

  it('cannot be confirmed by a member who is not an admin', async () => {
    await setOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    await turn(`/model ${FALLBACK}`, config('all'), callLLM, { chat: GROUP });

    expect((await storedMetadata()).model_override_confirmed).toBeUndefined();
  });

  it('applies to every member once a linked admin saves it again', async () => {
    await setOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);
    const saved = await turn(`/model ${FALLBACK}`, config('admin_only'), callLLM, { chat: GROUP, user: ADMIN });

    await turn('summarize the quarterly report please', config('admin_only'), callLLM, { chat: GROUP });

    expect([saved.text, modelOf(callLLM)]).toEqual([`Model switched for this chat: \`${FALLBACK}\``, FALLBACK]);
  });

  it('once confirmed, survives the setting being switched off and back on', async () => {
    await setConfirmedOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);
    await turn('summarize the quarterly report please', config('off'), callLLM, { chat: GROUP });

    await turn('summarize the quarterly report please', config('admin_only'), callLLM, { chat: GROUP });

    expect([modelOf2(callLLM, 0), modelOf2(callLLM, 1)]).toEqual([PRIMARY, FALLBACK]);
  });

  it('keeps other metadata when an admin confirms it', async () => {
    await db.run('UPDATE sessions SET metadata = ? WHERE id = ?', [JSON.stringify({ model_override: FALLBACK, title: 'Ops' }), sessionId]);
    const callLLM = vi.fn(async () => DONE);

    await turn(`/model ${FALLBACK}`, config('admin_only'), callLLM, { chat: GROUP, user: ADMIN });

    expect(await storedMetadata()).toEqual({ model_override: FALLBACK, model_override_confirmed: FALLBACK, title: 'Ops' });
  });
});

describe('clearing a chat\'s choice', () => {
  it('also clears an unconfirmed group choice', async () => {
    await setOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    await turn('/model auto', config('admin_only'), callLLM, { chat: GROUP, user: ADMIN });

    expect(await storedMetadata()).toEqual({});
  });

  it('removes the confirmation with the choice', async () => {
    await setConfirmedOverride(FALLBACK);
    const callLLM = vi.fn(async () => DONE);

    await turn('/model auto', config('admin_only'), callLLM, { chat: GROUP, user: ADMIN });

    expect(await storedMetadata()).toEqual({});
  });
});

