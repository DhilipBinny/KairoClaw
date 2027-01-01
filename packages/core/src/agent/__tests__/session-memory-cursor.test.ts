/**
 * #348 — session-memory progress is saved from the right starting point and
 * concurrent writers cannot overwrite each other.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatArgs, GatewayConfig, InboundMessage, ProviderResponse } from '@agw/types';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { MessageRepository } from '../../db/repositories/message.js';
import { SessionRepository } from '../../db/repositories/session.js';
import { runSessionEndExtraction } from '../session-end-extraction.js';
import {
  getSessionMemoryPath, saveSessionMemoryState, withSessionExtraction, isSessionExtractionActive, SESSION_MEMORY_TEMPLATE,
} from '../session-memory.js';
import { maybeExtractToProfile } from '../auto-memory.js';
import { runAgent, type AgentContext } from '../loop.js';

vi.mock('../auto-memory.js', () => ({ maybeExtractToProfile: vi.fn(async () => {}) }));

const SCOPE = 'user-1';
const MODEL = 'anthropic/claude-sonnet-4-20250514';
const OLD_ACTIVITY = '2026-01-01T00:00:00.000Z';
const NOTES = SESSION_MEMORY_TEMPLATE.replace('(No activity yet)', 'Drafting the report').replace('(No entries)', '- began');
/** Chat usage that grows the context past the growth threshold, so turn-end extraction runs. */
const GROWN_INPUT_TOKENS = 5_000;
const SAVED_STATE = { lastExtractedMessageId: 2, tokensAtLastExtraction: 100, extractionCount: 1, coverageVersion: 2 };

let workspace: string;
let db: TestDb;
let sessions: SessionRepository;
let messages: MessageRepository;

function config(sessionMemory: Record<string, unknown> = {}): GatewayConfig {
  return {
    model: { primary: MODEL, fallback: '', fallbackChain: [] },
    agent: {
      name: 'Test', workspace, maxToolRounds: 5,
      compactionThreshold: 0.75, softCompactionThreshold: 0.5, keepRecentMessages: 10,
      routing: { enabled: false }, sessionMemory,
    },
    gateway: { port: 3000, host: '0.0.0.0', token: '' },
    providers: {},
  } as unknown as GatewayConfig;
}

beforeEach(async () => {
  vi.mocked(maybeExtractToProfile).mockClear();
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-cursor-')));
  db = createTestDb();
  sessions = new SessionRepository(db as never);
  messages = new MessageRepository(db as never);
  await db.run(
    `INSERT INTO sessions (id, tenant_id, channel, model, metadata, updated_at) VALUES ('s1', 'test-tenant', 'telegram', ?, ?, ?)`,
    [MODEL, JSON.stringify({ sessionMemory: SAVED_STATE }), OLD_ACTIVITY],
  );
});

afterEach(() => {
  db.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

async function addRows(count: number): Promise<void> {
  const contents = Array.from({ length: count }, (_, i) => `message number ${i + 1}`);
  for (const content of contents) {
    await messages.create({ sessionId: 's1', tenantId: 'test-tenant', role: 'user', content });
  }
}

function writeNotes(): void {
  const file = getSessionMemoryPath(workspace, SCOPE, 's1');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, NOTES);
}

async function savedMetadata(): Promise<Record<string, unknown>> {
  return JSON.parse((await sessions.getById('s1'))!.metadata);
}

function notesReply(): ReturnType<typeof vi.fn> {
  return vi.fn(async (_args: ChatArgs) => ({ text: NOTES, usage: { inputTokens: 1, outputTokens: 1 } }) as unknown as ProviderResponse);
}

function reply(text: string, inputTokens = 1): ProviderResponse {
  return { text, usage: { inputTokens, outputTokens: 1 } } as unknown as ProviderResponse;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

async function currentSession(): Promise<AgentContext['session']> {
  return (await sessions.getById('s1'))! as AgentContext['session'];
}

async function turn(session: AgentContext['session'], callLLM: (args: ChatArgs) => Promise<ProviderResponse>): Promise<void> {
  const context = {
    db: db as never, config: config(), session, tenantId: 'test-tenant', scopeKey: SCOPE, model: MODEL, tools: [], callLLM,
  } as AgentContext;
  await runAgent({ text: 'hello', channel: 'telegram', chatId: 'telegram:1', chatType: 'private' } as InboundMessage, {}, context);
}

function endSession(callLLM: ReturnType<typeof vi.fn>, cfg = config()): Promise<void> {
  return runSessionEndExtraction({ sessionId: 's1', channel: 'telegram', scopeKey: SCOPE, db: db as never, config: cfg, callLLM: callLLM as never });
}

describe('listSinceId', () => {
  it('returns rows in id order even when timestamps run backwards', async () => {
    await db.run(`INSERT INTO messages (id, session_id, tenant_id, role, content, created_at) VALUES (5, 's1', 'test-tenant', 'user', 'a', '2026-01-03T00:00:00Z')`);
    await db.run(`INSERT INTO messages (id, session_id, tenant_id, role, content, created_at) VALUES (6, 's1', 'test-tenant', 'user', 'b', '2026-01-02T00:00:00Z')`);
    await db.run(`INSERT INTO messages (id, session_id, tenant_id, role, content, created_at) VALUES (7, 's1', 'test-tenant', 'user', 'c', '2026-01-01T00:00:00Z')`);

    const rows = await messages.listSinceId('s1', 4);

    expect(rows.map(r => r.id)).toEqual([5, 6, 7]);
  });
});

describe('session-end extraction', () => {
  it('continues from the saved cursor instead of starting over', async () => {
    await addRows(4);
    writeNotes();
    const callLLM = notesReply();

    await endSession(callLLM);

    const prompt = (callLLM.mock.calls[0]![0] as ChatArgs).messages[0]!.content as string;
    expect([prompt.includes('[User]: message number 2'), prompt.includes('message number 3'), prompt.includes('Drafting the report')]).toEqual([false, true, true]);
  });

  it('saves the new cursor without counting as chat activity', async () => {
    await addRows(4);
    writeNotes();

    await endSession(notesReply());

    const row = (await sessions.getById('s1'))!;
    expect([JSON.parse(row.metadata).sessionMemory.lastExtractedMessageId, row.updated_at]).toEqual([4, OLD_ACTIVITY]);
  });

  it('skips the notes when session memory is disabled', async () => {
    await addRows(4);
    const callLLM = notesReply();

    await endSession(callLLM, config({ enabled: false }));

    expect([callLLM.mock.calls.length, (await savedMetadata()).sessionMemory]).toEqual([0, SAVED_STATE]);
  });

  it('still runs the profile step when session memory is disabled', async () => {
    await addRows(4);

    await endSession(notesReply(), config({ enabled: false }));

    expect(maybeExtractToProfile).toHaveBeenCalledOnce();
  });

  it('holds the session extraction guard while it extracts', async () => {
    await addRows(4);
    writeNotes();
    const provider = deferred<ProviderResponse>();
    const callLLM = vi.fn(() => provider.promise);

    const ended = endSession(callLLM);
    await vi.waitFor(() => expect(callLLM).toHaveBeenCalledOnce());
    const heldDuringCall = isSessionExtractionActive('s1');
    provider.resolve(reply(NOTES));
    await ended;

    expect([heldDuringCall, isSessionExtractionActive('s1')]).toEqual([true, false]);
  });
});

describe('session metadata writers', () => {
  it('keeps the title, model override and cursor when they are written at the same time', async () => {
    const state = { lastExtractedMessageId: 9, tokensAtLastExtraction: 500, extractionCount: 2 };

    await Promise.all([
      saveSessionMemoryState('s1', state, sessions),
      sessions.mutateMetadata('s1', (meta) => { meta.title = 'Quarterly report'; }),
      sessions.mutateMetadata('s1', (meta) => { meta.model_override = MODEL; }, { touch: true }),
    ]);

    const meta = await savedMetadata();
    expect([meta.title, meta.model_override, meta.sessionMemory]).toEqual(['Quarterly report', MODEL, state]);
  });
});

describe('turn-end extraction', () => {
  it('does not overwrite newer saved progress with a stale starting state', async () => {
    const staleSession = { ...(await sessions.getById('s1'))!, metadata: '{}' };

    await turn(staleSession, async () => reply('ok'));
    // Any metadata write started during the turn is queued ahead of this one.
    await sessions.mutateMetadata('s1', () => {});

    expect((await savedMetadata()).sessionMemory).toEqual(SAVED_STATE);
  });

  it('holds the session extraction guard while its provider call runs', async () => {
    await addRows(4);
    writeNotes();
    const provider = deferred<ProviderResponse>();
    const memoryCall = vi.fn(() => provider.promise);

    await turn(await currentSession(), (args) => (args.purpose === 'memory' ? memoryCall() : Promise.resolve(reply('done', GROWN_INPUT_TOKENS))));
    await vi.waitFor(() => expect(memoryCall).toHaveBeenCalledOnce());
    const heldDuringCall = isSessionExtractionActive('s1');
    provider.resolve(reply(NOTES));
    await withSessionExtraction('s1', async () => {});

    const lastRowId = (await messages.listBySession('s1')).at(-1)!.id;
    const saved = (await savedMetadata()).sessionMemory as { lastExtractedMessageId: number };
    expect([heldDuringCall, saved.lastExtractedMessageId]).toEqual([true, lastRowId]);
  });

  it('runs profile extraction after notes were written', async () => {
    await addRows(4);
    writeNotes();

    await turn(await currentSession(), async (args) => reply(args.purpose === 'memory' ? NOTES : 'done', GROWN_INPUT_TOKENS));
    await withSessionExtraction('s1', async () => {});

    expect(maybeExtractToProfile).toHaveBeenCalledOnce();
  });

  it('skips profile extraction when every extraction batch failed', async () => {
    await addRows(4);
    writeNotes();

    await turn(await currentSession(), async (args) => reply(args.purpose === 'memory' ? 'not valid notes' : 'done', GROWN_INPUT_TOKENS));
    await withSessionExtraction('s1', async () => {});

    expect(maybeExtractToProfile).not.toHaveBeenCalled();
  });
});
