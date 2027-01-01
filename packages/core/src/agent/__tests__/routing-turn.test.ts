/**
 * With routing on, a short continuation after a complex turn stays on the
 * complex turn's model, and only completed turns set that tier.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import os from 'node:os';
import { runAgent, type AgentContext } from '../loop.js';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import type { InboundMessage, GatewayConfig, ProviderResponse } from '@agw/types';

const PRIMARY = 'anthropic/claude-sonnet-4-20250514';
const FAST = 'anthropic/claude-haiku-4-5-20251001';
const POWERFUL = 'anthropic/claude-opus-4-6';
const DONE = { text: 'done', usage: { inputTokens: 1, outputTokens: 1 } } as unknown as ProviderResponse;

let db: TestDb;
let sessionId: string;

beforeEach(async () => {
  db = createTestDb();
  // A fresh session id per test: the tier memory is process-wide.
  sessionId = `s-${Math.random().toString(36).slice(2)}`;
  await db.run(`INSERT INTO sessions (id, tenant_id, channel, model) VALUES (?, 'test-tenant', 'telegram', ?)`, [sessionId, PRIMARY]);
});

afterEach(() => db.close?.());

const config = {
  model: { primary: PRIMARY, fallback: '', fallbackChain: [] },
  agent: {
    name: 'Test', workspace: os.tmpdir(), maxToolRounds: 5,
    compactionThreshold: 0.75, softCompactionThreshold: 0.5, keepRecentMessages: 10,
    sessionMemory: { enabled: false },
    routing: { enabled: true, fastModel: FAST, powerfulModel: POWERFUL, llmClassifier: false, shortMessageThreshold: 50, opusPatterns: ['^design '] },
  },
  gateway: { port: 3000, host: '0.0.0.0', token: '' },
  providers: {},
} as unknown as GatewayConfig;

async function turn(text: string, callLLM: AgentContext['callLLM'], extra: Partial<AgentContext> = {}): Promise<void> {
  const session = (await db.get<AgentContext['session']>('SELECT * FROM sessions WHERE id = ?', [sessionId]))!;
  await runAgent({ text, channel: 'telegram', chatId: 'telegram:1', chatType: 'private' } as InboundMessage, {}, {
    db: db as never, config, session, tenantId: 'test-tenant', ephemeral: false, tools: [], callLLM, ...extra,
    isProviderAvailable: (prefix: string) => prefix === 'anthropic',
  } as AgentContext);
}

const modelOf = (callLLM: ReturnType<typeof vi.fn>, call: number) => (callLLM.mock.calls[call]![0] as { model: string }).model;

describe('routing a continuation', () => {
  it('keeps "yes" on the powerful model after a powerful turn', async () => {
    const callLLM = vi.fn(async () => DONE);
    await turn('design a data pipeline for invoices', callLLM);

    await turn('yes', callLLM);

    expect([modelOf(callLLM, 0), modelOf(callLLM, 1)]).toEqual([POWERFUL, POWERFUL]);
  });

  it('sends "thanks" to the fast model even after a powerful turn', async () => {
    const callLLM = vi.fn(async () => DONE);
    await turn('design a data pipeline for invoices', callLLM);

    await turn('thanks', callLLM);

    expect(modelOf(callLLM, 1)).toBe(FAST);
  });

  it('does not let a failed powerful turn set the tier for the next "yes"', async () => {
    const failing = vi.fn(async () => { throw new Error('invalid x-api-key'); });
    await turn('design a data pipeline for invoices', failing);
    const callLLM = vi.fn(async () => DONE);

    await turn('yes', callLLM);

    expect(modelOf(callLLM, 0)).toBe(FAST);
  });

  it.each([['/new'], ['/reset']])('does not carry the old tier past %s', async (command) => {
    const callLLM = vi.fn(async () => DONE);
    await turn('design a data pipeline for invoices', callLLM);
    await turn(command, callLLM);

    await turn('yes', callLLM);

    expect(modelOf(callLLM, 1)).toBe(FAST);
  });

  it('lets a fast turn in between replace the powerful tier', async () => {
    const callLLM = vi.fn(async () => DONE);
    await turn('design a data pipeline for invoices', callLLM);
    await turn('thanks', callLLM);

    await turn('yes', callLLM);

    expect(modelOf(callLLM, 2)).toBe(FAST);
  });

  it('clears the tier after a completed turn that was not routed', async () => {
    const callLLM = vi.fn(async () => DONE);
    await turn('design a data pipeline for invoices', callLLM);
    await turn('summarise it', callLLM, { model: PRIMARY });

    await turn('yes', callLLM);

    expect(modelOf(callLLM, 2)).toBe(FAST);
  });

  it('does not let an ephemeral turn set the tier', async () => {
    const callLLM = vi.fn(async () => DONE);
    await turn('design a data pipeline for invoices', callLLM, { ephemeral: true });

    await turn('yes', callLLM);

    expect(modelOf(callLLM, 1)).toBe(FAST);
  });
});
