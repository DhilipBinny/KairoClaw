/**
 * A turn stopped before it starts (while queued, or during model routing)
 * stores nothing and calls no answering model.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import os from 'node:os';
import { runAgent, type AgentContext } from '../loop.js';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import type { InboundMessage, GatewayConfig, ProviderResponse } from '@agw/types';

const PRIMARY = 'anthropic/claude-sonnet-4-20250514';
const CLASSIFIED = { text: '{"tier":"powerful"}', usage: { inputTokens: 1, outputTokens: 1 } } as unknown as ProviderResponse;
const LONG_TEXT = 'please look at the quarterly numbers and tell me what changed since the last review';

let db: TestDb;
let sessionId: string;

beforeEach(async () => {
  db = createTestDb();
  sessionId = `s-${Math.random().toString(36).slice(2)}`;
  await db.run(`INSERT INTO sessions (id, tenant_id, channel, model) VALUES (?, 'test-tenant', 'web', ?)`, [sessionId, PRIMARY]);
});

afterEach(() => db.close?.());

function config(classifier: boolean): GatewayConfig {
  return {
    model: { primary: PRIMARY, fallback: '', fallbackChain: [] },
    agent: {
      name: 'Test', workspace: os.tmpdir(), maxToolRounds: 5,
      compactionThreshold: 0.75, softCompactionThreshold: 0.5, keepRecentMessages: 10,
      sessionMemory: { enabled: false },
      routing: {
        enabled: classifier, fastModel: 'anthropic/claude-haiku-4-5-20251001', powerfulModel: 'anthropic/claude-opus-4-6',
        llmClassifier: classifier, shortMessageThreshold: 10,
      },
    },
    gateway: { port: 3000, host: '0.0.0.0', token: '' },
    providers: {},
  } as unknown as GatewayConfig;
}

async function turn(callLLM: AgentContext['callLLM'], signal: AbortSignal, classifier = false) {
  const session = (await db.get<AgentContext['session']>('SELECT * FROM sessions WHERE id = ?', [sessionId]))!;
  const inbound = { text: LONG_TEXT, channel: 'web', chatId: 'web:u1:main', chatType: 'private' } as InboundMessage;
  return runAgent(inbound, {}, {
    db: db as never, config: config(classifier), session, tenantId: 'test-tenant', ephemeral: false, tools: [], callLLM,
    signal, isProviderAvailable: () => true,
  } as AgentContext);
}

async function storedMessages(): Promise<number> {
  const row = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?', [sessionId]);
  return Number(row?.n ?? 0);
}

describe('a turn stopped before it starts', () => {
  it('stores no message and calls no model when stopped while queued', async () => {
    const callLLM = vi.fn(async () => CLASSIFIED);
    const stop = new AbortController();
    stop.abort();

    const result = await turn(callLLM, stop.signal);

    expect([result.aborted, callLLM.mock.calls.length, await storedMessages()]).toEqual([true, 0, 0]);
  });

  it('passes the stop signal to the routing classifier', async () => {
    const callLLM = vi.fn(async (_args: { signal?: AbortSignal }) => CLASSIFIED);
    const stop = new AbortController();

    await turn(callLLM as never, stop.signal, true);

    // First call is the classifier, second the answering model.
    expect([callLLM.mock.calls.length, callLLM.mock.calls[0]![0].signal === stop.signal]).toEqual([2, true]);
  });

  it('stores no message when stopped during routing', async () => {
    const stop = new AbortController();
    const callLLM = vi.fn(async () => { stop.abort(); return CLASSIFIED; });

    const result = await turn(callLLM, stop.signal, true);

    expect([result.aborted, callLLM.mock.calls.length, await storedMessages()]).toEqual([true, 1, 0]);
  });
});

describe('a command stopped before it starts', () => {
  it('does not run /reset', async () => {
    await db.run(`INSERT INTO messages (session_id, tenant_id, role, content) VALUES (?, 'test-tenant', 'user', 'keep me')`, [sessionId]);
    const session = (await db.get<AgentContext['session']>('SELECT * FROM sessions WHERE id = ?', [sessionId]))!;
    const stop = new AbortController();
    stop.abort();

    const result = await runAgent({ text: '/reset', channel: 'web', chatId: 'web:u1:main', chatType: 'private' } as InboundMessage, {}, {
      db: db as never, config: config(false), session, tenantId: 'test-tenant', ephemeral: false, tools: [],
      callLLM: vi.fn(async () => CLASSIFIED), signal: stop.signal, isProviderAvailable: () => true,
    } as AgentContext);

    expect([result.aborted, await storedMessages()]).toEqual([true, 1]);
  });
});

describe('a caption sent with images', () => {
  it('is never run as a command', async () => {
    await db.run(`INSERT INTO messages (session_id, tenant_id, role, content) VALUES (?, 'test-tenant', 'user', 'keep me')`, [sessionId]);
    const session = (await db.get<AgentContext['session']>('SELECT * FROM sessions WHERE id = ?', [sessionId]))!;
    const callLLM = vi.fn(async () => ({ text: 'a cat', usage: { inputTokens: 1, outputTokens: 1 } }) as unknown as ProviderResponse);
    const inbound = {
      text: '/reset', channel: 'web', chatId: 'web:u1:main', chatType: 'private', images: [{ data: 'aW1n', mimeType: 'image/png' }],
    } as InboundMessage;

    const result = await runAgent(inbound, {}, {
      db: db as never, config: config(false), session, tenantId: 'test-tenant', ephemeral: false, tools: [],
      callLLM, signal: new AbortController().signal, isProviderAvailable: () => true,
    } as AgentContext);

    expect([result.text, callLLM.mock.calls.length > 0, await storedMessages() > 1]).toEqual(['a cat', true, true]);
  });
});
