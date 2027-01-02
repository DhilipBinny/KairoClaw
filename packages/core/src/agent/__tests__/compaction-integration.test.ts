/**
 * How the session-memory cursor (#348), verified compaction coverage (#349),
 * the expiry handoff (#347) and the request budget (#350) behave together.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatArgs, GatewayConfig, InboundMessage, ProviderResponse, ToolDefinition } from '@agw/types';
import { deriveScopeKey } from '@agw/memory-engine';
import { COMPACTION_STOPPED_TEXT } from '@agw/agent-core';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { MessageRepository, type MessageRow } from '../../db/repositories/message.js';
import { SessionRepository } from '../../db/repositories/session.js';
import { checkAndCompact, compactSession, COMPACTION_NOOP_REASONS } from '../compaction.js';
import { runAgent, type AgentContext } from '../loop.js';
import { handleSlashCommand } from '../slash-commands.js';
import { estimateTurnOverhead } from '../request-budget.js';
import { runSessionEndExtraction } from '../session-end-extraction.js';
import { sessionCreationMetadata, sessionRollover } from '../session-handoff.js';
import { extractAndSaveSessionMemory, getSessionMemoryPath, withSessionExtraction, SESSION_MEMORY_TEMPLATE, type SessionMemoryState } from '../session-memory.js';

vi.mock('../auto-memory.js', () => ({ maybeExtractToProfile: vi.fn(async () => {}) }));
vi.mock('../request-budget.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../request-budget.js')>();
  return { ...actual, estimateTurnOverhead: vi.fn(actual.estimateTurnOverhead) };
});

const TENANT = 'test-tenant';
const MODEL = 'test-model';
const SCOPE = 'user-1';
const KEEP = 4;
const ROWS = 16;
const BODY = 'x'.repeat(600);
/** With this window and reply allowance a 16-row history is over the hard threshold while the request alone fits. */
const SMALL_WINDOW = 5_000;
const SMALL_OUTPUT_ALLOWANCE = 1_000;
/** A measured overhead that leaves the 16-row history over the hard threshold of the small window. */
const MEASURED_OVERHEAD = 2_000;
/** `/compact` measures no request and budgets with the fixed default overhead, so it needs a larger window. */
const MANUAL_COMPACT_WINDOW = 10_000;
const GROWN_INPUT_TOKENS = 5_000;
const THINKING = JSON.stringify([{ thinking: 'Check the totals first', signature: 'sig-xyz' }]);
const NOTES_MARKER = 'Drafting the report';
const NOTES = SESSION_MEMORY_TEMPLATE.replace('(No activity yet)', NOTES_MARKER).replace('(No entries)', '- began');
/** Valid notes, but longer than compaction may use whole. */
const LONG_NOTES = NOTES + '\n- detail '.repeat(1_400);
const SUMMARY = '## Active Tasks\n- report\n## Resolved Topics\n- none\n## Key Facts\n- f\n## Current Work\n- w';
/** A summary far larger than the history it would replace. */
const OVERSIZED_SUMMARY = `## Active Tasks\n- ${'y'.repeat(30_000)}`;
const HANDOFF_MARKER = 'Revenue table added';
/** Rows left after trimming a 16-row history: over the soft but under the hard threshold of the manual window. */
const SOFT_STAGE_ROWS = 8;
/** A deferred tool schema large enough to matter in the request budget. */
const LARGE_SCHEMA_DESCRIPTION = 'z'.repeat(8_000);

let workspace: string;
let db: TestDb;
let sessions: SessionRepository;

function config(capabilities: Record<string, unknown> = { [MODEL]: { contextWindow: SMALL_WINDOW, maxOutputTokens: SMALL_OUTPUT_ALLOWANCE } }): GatewayConfig {
  return {
    model: { primary: MODEL, fallback: '', fallbackChain: [] },
    models: { capabilities },
    agent: {
      name: 'Test', workspace, maxToolRounds: 5,
      compactionThreshold: 0.75, softCompactionThreshold: 0.5, keepRecentMessages: KEEP,
      routing: { enabled: false }, sessionMemory: {},
    },
    gateway: { port: 3000, host: '0.0.0.0', token: '' },
    providers: {},
  } as unknown as GatewayConfig;
}

/** The default (large) window: no pre-turn compaction, so only reactive recovery compacts. */
const largeWindow = (): GatewayConfig => config({});

function reply(text: string, inputTokens = 1): ProviderResponse {
  return { text, usage: { inputTokens, outputTokens: 1 } } as unknown as ProviderResponse;
}

function verified(cursor: number): SessionMemoryState {
  return { lastExtractedMessageId: cursor, tokensAtLastExtraction: 100, extractionCount: 2, coverageVersion: 2 };
}

async function createSession(id: string, state: SessionMemoryState | null, extra: Record<string, unknown> = {}, userId: string | null = null): Promise<void> {
  const metadata = JSON.stringify({ ...extra, ...(state ? { sessionMemory: state } : {}) });
  await db.run(
    `INSERT INTO sessions (id, tenant_id, user_id, channel, chat_id, model, metadata) VALUES (?, ?, ?, 'telegram', 'telegram:1', ?, ?)`,
    [id, TENANT, userId, MODEL, metadata],
  );
}

/** Rows `message 1..count` alternating user/assistant, in time order, with ids idBase+1.. (ids are unique across sessions). */
async function insertRows(sessionId: string, count: number, opts: { thinkingOn?: number; idBase?: number } = {}): Promise<void> {
  const base = Date.parse('2026-01-01T00:00:00Z');
  for (let id = 1; id <= count; id++) {
    await db.run(
      `INSERT INTO messages (id, session_id, tenant_id, role, content, thinking_blocks, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id + (opts.idBase ?? 0), sessionId, TENANT, id % 2 === 1 ? 'user' : 'assistant', `message ${id} ${BODY}`,
        id === opts.thinkingOn ? THINKING : null, new Date(base + id * 1_000).toISOString()],
    );
  }
}

function writeNotes(content: string, scope: string | null = SCOPE, sessionId = 's1'): void {
  const file = getSessionMemoryPath(workspace, scope, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

async function savedState(sessionId = 's1'): Promise<SessionMemoryState> {
  return JSON.parse((await sessions.getById(sessionId))!.metadata).sessionMemory;
}

async function rows(sessionId = 's1'): Promise<MessageRow[]> {
  return new MessageRepository(db as never).listBySession(sessionId);
}

async function rowFor(n: number, sessionId = 's1'): Promise<MessageRow> {
  return (await rows(sessionId)).find(r => r.content.startsWith(`message ${n} `))!;
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

function promptText(args: ChatArgs): string {
  const prompt = args.systemPrompt as { cached: string; dynamic: string } | string | undefined;
  return typeof prompt === 'string' ? prompt : `${prompt?.cached ?? ''}\n${prompt?.dynamic ?? ''}`;
}

/** Records calls by purpose; chat replies may throw once to simulate an overflowing request. */
function recordingLLM(opts: { memory?: string; compaction?: string; overflowFirst?: boolean; chatTokens?: number }) {
  const calls: { memory: ChatArgs[]; compaction: ChatArgs[]; chat: ChatArgs[] } = { memory: [], compaction: [], chat: [] };
  const fn = vi.fn(async (args: ChatArgs) => {
    if (args.purpose === 'memory') { calls.memory.push(args); return reply(opts.memory ?? 'not valid notes'); }
    if (args.purpose === 'compaction') { calls.compaction.push(args); return reply(opts.compaction ?? SUMMARY); }
    calls.chat.push(args);
    if (opts.overflowFirst && calls.chat.length === 1) throw new Error('prompt is too long');
    return reply('done', opts.chatTokens ?? 1);
  });
  return { fn, calls };
}

interface TurnOpts {
  sessionId?: string;
  scopeKey?: string | null;
  cfg?: GatewayConfig;
  refreshTools?: AgentContext['refreshTools'];
}

function startTurn(callLLM: (args: ChatArgs) => Promise<ProviderResponse>, opts: TurnOpts = {}): Promise<unknown> {
  return sessions.getById(opts.sessionId ?? 's1').then(session => runAgent(
    { text: 'continue', channel: 'telegram', chatId: 'telegram:1', chatType: 'private' } as InboundMessage, {},
    {
      db: db as never, config: opts.cfg ?? config(), session: session!, tenantId: TENANT, scopeKey: opts.scopeKey === undefined ? SCOPE : opts.scopeKey,
      model: MODEL, tools: [], refreshTools: opts.refreshTools, callLLM,
    } as AgentContext,
  ));
}

/** Run a turn and wait for the extraction it queues at the end. */
async function runTurn(callLLM: (args: ChatArgs) => Promise<ProviderResponse>, opts: TurnOpts = {}): Promise<void> {
  await startTurn(callLLM, opts);
  await withSessionExtraction(opts.sessionId ?? 's1', async () => {});
}

beforeEach(() => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'compaction-integration-')));
  db = createTestDb();
  sessions = new SessionRepository(db as never);
  vi.mocked(estimateTurnOverhead).mockClear();
});

afterEach(() => {
  db.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('verified notes and the retention cut', () => {
  it('keeps signed thinking on a retained row and remaps the cursor onto it, without an LLM call', async () => {
    await createSession('s1', verified(14));
    await insertRows('s1', ROWS, { thinkingOn: 14 });
    writeNotes(NOTES);
    const llm = recordingLLM({});

    const result = await compactSession('s1', TENANT, MODEL, db as never, config(), llm.fn as never, SCOPE);

    const kept = await rowFor(14);
    expect([result.method, llm.fn.mock.calls.length, kept.thinking_blocks, (await savedState()).lastExtractedMessageId])
      .toEqual(['session-memory', 0, THINKING, kept.id]);
  });

  it('leaves ids, extraction progress and notes alone when no summary would shrink the history', async () => {
    // Its own session: the ineffective-prefix memo this no-op records is process-wide.
    await createSession('n1', verified(5));
    await insertRows('n1', ROWS);
    writeNotes(NOTES, SCOPE, 'n1');
    const llm = recordingLLM({ memory: LONG_NOTES, compaction: OVERSIZED_SUMMARY });

    const result = await compactSession('n1', TENANT, MODEL, db as never, config(), llm.fn as never, SCOPE);

    const archive = path.join(workspace, 'scopes', SCOPE, 'archives', 'n1.jsonl');
    expect([
      result.reason, llm.calls.compaction.length > 0, (await rows('n1')).map(r => r.id),
      await savedState('n1'), fs.readFileSync(getSessionMemoryPath(workspace, SCOPE, 'n1'), 'utf8').trimEnd(), fs.existsSync(archive),
    ]).toEqual([
      COMPACTION_NOOP_REASONS.noReduction, true, Array.from({ length: ROWS }, (_, i) => i + 1),
      expect.objectContaining({ lastExtractedMessageId: ROWS, coverageVersion: 2 }), LONG_NOTES.trimEnd(), false,
    ]);
  });
});

describe('manual /compact', () => {
  it('tries again on a history the pre-turn check remembers as not shrinking', async () => {
    // Its own session: the ineffective-prefix memo is process-wide.
    await createSession('m1', null);
    await insertRows('m1', ROWS, { idBase: 2_000 });
    const cfg = config({ [MODEL]: { contextWindow: MANUAL_COMPACT_WINDOW, maxOutputTokens: SMALL_OUTPUT_ALLOWANCE } });
    const llm = recordingLLM({ compaction: OVERSIZED_SUMMARY });
    const attempts: number[] = [];
    await checkAndCompact('m1', MODEL, db as never, cfg, llm.fn as never, TENANT, SCOPE);
    attempts.push(llm.calls.compaction.length);
    await checkAndCompact('m1', MODEL, db as never, cfg, llm.fn as never, TENANT, SCOPE);
    attempts.push(llm.calls.compaction.length);

    await handleSlashCommand('/compact', '', { db: db as never, config: cfg, session: (await sessions.getById('m1'))!, tenantId: TENANT, scopeKey: SCOPE, callLLM: llm.fn as never });

    const [first, second] = attempts as [number, number];
    expect([first > 0, second === first, llm.calls.compaction.length > second]).toEqual([true, true, true]);
  });
});

describe('reactive rewrite inside a turn', () => {
  it('refreshes the extraction state and drops the injected notes now carried by the summary', async () => {
    // A pending backlog: a stale in-memory state would extract again at turn end.
    await createSession('s1', { ...verified(5), pending: true });
    await insertRows('s1', ROWS);
    writeNotes(NOTES);
    const llm = recordingLLM({ memory: NOTES, overflowFirst: true, chatTokens: GROWN_INPUT_TOKENS });

    await runTurn(llm.fn, { cfg: largeWindow() });

    const [overflowing, retry] = llm.calls.chat;
    const retrySummary = retry!.messages[0]!.content as string;
    expect([
      promptText(overflowing!).includes(NOTES_MARKER), promptText(retry!).includes(NOTES_MARKER),
      retrySummary.startsWith('[Context Summary') && retrySummary.includes(NOTES_MARKER), llm.calls.memory.length,
    ]).toEqual([true, false, true, 1]);
  });
});

describe('handoff and the request budget', () => {
  const lookup = { name: 'lookup', description: 'Look up', parameters: { type: 'object', properties: {} } } as ToolDefinition;

  /** A linked user's expired session and its replacement, which already holds a long history. */
  async function expiredWithLongReplacement(): Promise<void> {
    await db.run(`INSERT INTO users (id, tenant_id, name, role, api_key_hash) VALUES ('u1', ?, 'Ana', 'user', 'h1')`, [TENANT]);
    await createSession('old', null, sessionCreationMetadata(null, 'telegram', 'u1'), 'u1');
    const messages = new MessageRepository(db as never);
    await messages.create({ sessionId: 'old', tenantId: TENANT, role: 'user', content: 'add the revenue table' });
    await messages.create({ sessionId: 'old', tenantId: TENANT, role: 'assistant', content: HANDOFF_MARKER });
    await createSession('new', null, sessionCreationMetadata('old', 'telegram', 'u1'), 'u1');
    await insertRows('new', ROWS, { idBase: 1_000 });
  }

  it('counts the handoff in the measured overhead and keeps it after pre-turn compaction and a tool refresh', async () => {
    await expiredWithLongReplacement();
    const llm = recordingLLM({});

    await runTurn(llm.fn, { sessionId: 'new', scopeKey: 'u1', refreshTools: async () => [lookup] });

    const measuredPrompt = vi.mocked(estimateTurnOverhead).mock.calls[0]![0].systemPrompt.dynamic;
    const rewritten = (await rows('new'))[0]!.content.startsWith('[Context Summary');
    expect([measuredPrompt.includes(HANDOFF_MARKER), rewritten, llm.calls.chat.map(c => promptText(c).includes(HANDOFF_MARKER))])
      .toEqual([true, true, [true]]);
  });

  it('keeps the handoff in the prompt rebuilt after a reactive rewrite', async () => {
    await expiredWithLongReplacement();
    const llm = recordingLLM({ overflowFirst: true });

    await runTurn(llm.fn, { sessionId: 'new', scopeKey: 'u1', cfg: largeWindow() });

    const retry = llm.calls.chat[1]!;
    expect([(retry.messages[0]!.content as string).startsWith('[Context Summary'), promptText(retry).includes(HANDOFF_MARKER)]).toEqual([true, true]);
  });
});

describe('compaction and other session work', () => {
  it('lets a below-threshold turn run while a background extraction holds the guard', async () => {
    await createSession('s1', verified(2));
    await insertRows('s1', 2);
    const blocked = deferred();
    const background = withSessionExtraction('s1', () => blocked.promise);
    const llm = recordingLLM({});

    const turn = startTurn(llm.fn);
    await vi.waitFor(() => expect(llm.calls.chat).toHaveLength(1));
    blocked.resolve();
    await Promise.all([background, turn]);

    expect(vi.mocked(estimateTurnOverhead)).toHaveBeenCalledOnce();
  });

  it('keeps a concurrent rename from overwriting the remapped cursor before the rewrite commits', async () => {
    await createSession('s1', verified(14));
    await insertRows('s1', ROWS);
    writeNotes(NOTES);
    const atCommit = deferred();
    const commit = deferred();
    const txDb = { ...db, transaction: async <T>(fn: () => Promise<T>) => { const r = await fn(); atCommit.resolve(); await commit.promise; return r; } };
    let renamedBeforeCommit = false;

    const compaction = checkAndCompact('s1', MODEL, txDb as never, config(), recordingLLM({}).fn as never, TENANT, SCOPE, { overheadTokens: MEASURED_OVERHEAD });
    await atCommit.promise;
    const rename = sessions.mutateMetadata('s1', (meta) => { meta.title = 'Q3'; renamedBeforeCommit = true; });
    await new Promise(resolve => setImmediate(resolve));
    const ranEarly = renamedBeforeCommit;
    commit.resolve();
    const [result] = await Promise.all([compaction, rename]);

    const meta = JSON.parse((await sessions.getById('s1'))!.metadata);
    expect([result.method, ranEarly, meta.title, meta.sessionMemory.lastExtractedMessageId]).toEqual(['session-memory', false, 'Q3', (await rowFor(14)).id]);
  });
});

describe('sender change at automatic expiry', () => {
  it('shows an unlinked newcomer neither the expired messages nor notes, and keeps its notes in the old scope', async () => {
    const scopeA = deriveScopeKey('telegram', '111')!;
    const scopeB = deriveScopeKey('telegram', '222')!;
    await createSession('old', null, sessionCreationMetadata(null, 'telegram', scopeA));
    const messages = new MessageRepository(db as never);
    await messages.create({ sessionId: 'old', tenantId: TENANT, role: 'user', content: 'my private plans' });
    await messages.create({ sessionId: 'old', tenantId: TENANT, role: 'assistant', content: HANDOFF_MARKER });
    writeNotes(NOTES, scopeA, 'old');
    // What index.ts does when sender B's message finds A's session expired.
    const rollover = sessionRollover((await sessions.getById('old'))!, { tenantId: TENANT, channel: 'telegram', chatId: 'telegram:1' });
    await createSession('new', null, sessionCreationMetadata(rollover.expiredSessionId, 'telegram', scopeB));
    const llm = recordingLLM({ memory: NOTES });

    await runTurn(llm.fn, { sessionId: 'new', scopeKey: scopeB, cfg: largeWindow() });
    await runSessionEndExtraction({ sessionId: 'old', channel: 'telegram', scopeKey: rollover.extractionScope!, db: db as never, config: largeWindow(), callLLM: llm.fn as never });

    const seen = JSON.stringify(llm.calls.chat.map(c => [promptText(c), c.messages]));
    expect([
      seen.includes('my private plans'), seen.includes(HANDOFF_MARKER), seen.includes(NOTES_MARKER),
      fs.existsSync(getSessionMemoryPath(workspace, scopeA, 'old')), fs.existsSync(getSessionMemoryPath(workspace, scopeB, 'old')),
    ]).toEqual([false, false, false, true, false]);
  });
});

describe('catch-up extraction during one hard compaction', () => {
  it('runs at most once across retention candidates', async () => {
    // Own sessions: the ineffective-prefix memo is process-wide.
    await createSession('c1', verified(2));
    await insertRows('c1', ROWS, { idBase: 4_000 });
    await createSession('c2', verified(2));
    await insertRows('c2', ROWS, { idBase: 5_000 });
    const single = recordingLLM({});
    await extractAndSaveSessionMemory({ sessionId: 'c2', scopeKey: SCOPE, db: db as never, config: config(), currentTokens: 1_000, callLLM: single.fn as never });
    const llm = recordingLLM({ compaction: OVERSIZED_SUMMARY });

    await compactSession('c1', TENANT, MODEL, db as never, config(), llm.fn as never, SCOPE);

    expect([llm.calls.compaction.length > 1, llm.calls.memory.length]).toEqual([true, single.calls.memory.length]);
  });
});

describe('ineffective-prefix memo', () => {
  it('is forgotten once the session notes advance', async () => {
    await createSession('m2', verified(2));
    await insertRows('m2', ROWS, { idBase: 6_000 });
    const cfg = config({ [MODEL]: { contextWindow: MANUAL_COMPACT_WINDOW, maxOutputTokens: SMALL_OUTPUT_ALLOWANCE } });
    const oversized = recordingLLM({ compaction: OVERSIZED_SUMMARY });
    await checkAndCompact('m2', MODEL, db as never, cfg, oversized.fn as never, TENANT, SCOPE);
    const remembered = await checkAndCompact('m2', MODEL, db as never, cfg, oversized.fn as never, TENANT, SCOPE);
    await withSessionExtraction('m2', () => extractAndSaveSessionMemory({
      sessionId: 'm2', scopeKey: SCOPE, db: db as never, config: cfg, currentTokens: 1_000, callLLM: recordingLLM({ memory: NOTES }).fn as never,
    }));

    const result = await checkAndCompact('m2', MODEL, db as never, cfg, recordingLLM({}).fn as never, TENANT, SCOPE);

    expect([remembered.compacted, result.compacted, result.method]).toEqual([false, true, 'session-memory']);
  });

  it('is not consulted by /compact when history reaches the hard stage while it waits for the guard', async () => {
    await createSession('m3', null);
    await insertRows('m3', ROWS, { idBase: 7_000 });
    const cfg = config({ [MODEL]: { contextWindow: MANUAL_COMPACT_WINDOW, maxOutputTokens: SMALL_OUTPUT_ALLOWANCE } });
    const llm = recordingLLM({ compaction: OVERSIZED_SUMMARY });
    await checkAndCompact('m3', MODEL, db as never, cfg, llm.fn as never, TENANT, SCOPE);
    const attemptsBefore = llm.calls.compaction.length;
    const tail = (await rows('m3')).slice(SOFT_STAGE_ROWS);
    await db.run('DELETE FROM messages WHERE session_id = ? AND id > ?', ['m3', 7_000 + SOFT_STAGE_ROWS]);
    const blocked = deferred();
    const background = withSessionExtraction('m3', () => blocked.promise);
    const listed = vi.spyOn(MessageRepository.prototype, 'listBySession');

    const request = handleSlashCommand('/compact', '', { db: db as never, config: cfg, session: (await sessions.getById('m3'))!, tenantId: TENANT, scopeKey: SCOPE, callLLM: llm.fn as never });
    await vi.waitFor(() => expect(listed).toHaveBeenCalledTimes(2));
    await Promise.all(tail.map(row => db.run(
      'INSERT INTO messages (id, session_id, tenant_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)', [row.id, 'm3', TENANT, row.role, row.content, row.created_at],
    )));
    blocked.resolve();
    await Promise.all([background, request]);
    listed.mockRestore();

    expect([attemptsBefore > 0, llm.calls.compaction.length > attemptsBefore]).toEqual([true, true]);
  });
});

describe('first-round tools', () => {
  it('budgets the first request with the deferred tools the session loaded earlier', async () => {
    await createSession('s1', verified(2));
    await insertRows('s1', 2);
    const loaded = { name: 'big_lookup', description: LARGE_SCHEMA_DESCRIPTION, parameters: { type: 'object', properties: {} } } as ToolDefinition;
    const llm = recordingLLM({});

    await runTurn(llm.fn, { cfg: largeWindow(), refreshTools: async () => [loaded] });

    const measured = vi.mocked(estimateTurnOverhead).mock.calls[0]![0].tools.map(t => t.name);
    expect([measured, llm.calls.chat[0]!.tools?.map(t => t.name)]).toEqual([['big_lookup'], ['big_lookup']]);
  });
});

describe('reactive compaction that makes no change', () => {
  it('uses the extraction state its catch-up saved for the turn-end decision', async () => {
    // A pending backlog: a stale in-memory state would extract again at turn end.
    await createSession('r1', { ...verified(5), pending: true });
    await insertRows('r1', ROWS, { idBase: 8_000 });
    writeNotes(NOTES, SCOPE, 'r1');
    const llm = recordingLLM({ memory: LONG_NOTES, compaction: OVERSIZED_SUMMARY, overflowFirst: true });

    await runTurn(llm.fn, { sessionId: 'r1', cfg: largeWindow() });

    const state = await savedState('r1');
    expect([llm.calls.chat.length, llm.calls.memory.length, state.pending ?? false]).toEqual([2, 1, false]);
  });
});

describe('a stop during summarization', () => {
  /** Stops the turn when asked for a summary; the provider then rejects, as an aborted request does. */
  function stoppingLLM(stop: AbortController) {
    return vi.fn(async (args: ChatArgs) => {
      if (args.purpose === 'compaction') { stop.abort(); throw new Error('aborted'); }
      if (args.purpose === 'memory') return reply('not valid notes');
      return reply('done');
    });
  }

  const ids = async (sessionId: string) => (await rows(sessionId)).map((r) => r.id);

  it('leaves the history unchanged instead of truncating it', async () => {
    await createSession('x1', null);
    await insertRows('x1', ROWS, { idBase: 3_000 });
    const before = await ids('x1');
    const stop = new AbortController();

    const outcome = await compactSession('x1', TENANT, MODEL, db as never, config(), stoppingLLM(stop) as never, SCOPE, { signal: stop.signal })
      .then(() => 'completed', () => 'rejected');

    expect([outcome, await ids('x1')]).toEqual(['rejected', before]);
  });

  it('ends a turn stopped during pre-turn compaction with history unchanged and no answer', async () => {
    await createSession('x2', null);
    await insertRows('x2', ROWS, { idBase: 4_000 });
    const before = await ids('x2');
    const stop = new AbortController();
    const llm = stoppingLLM(stop);

    const result = await runAgent(
      { text: 'continue', channel: 'telegram', chatId: 'telegram:1', chatType: 'private' } as InboundMessage, {},
      { db: db as never, config: config(), session: (await sessions.getById('x2'))!, tenantId: TENANT, scopeKey: SCOPE, model: MODEL, tools: [], callLLM: llm, signal: stop.signal } as AgentContext,
    );

    const chatCalls = llm.mock.calls.filter(([a]) => a.purpose !== 'compaction' && a.purpose !== 'memory').length;
    expect([result.aborted, chatCalls, await ids('x2')]).toEqual([true, 0, before]);
  });

  it('leaves the history unchanged when /compact is stopped', async () => {
    await createSession('x3', null);
    await insertRows('x3', ROWS, { idBase: 5_000 });
    const before = await ids('x3');
    const cfg = config({ [MODEL]: { contextWindow: MANUAL_COMPACT_WINDOW, maxOutputTokens: SMALL_OUTPUT_ALLOWANCE } });
    const stop = new AbortController();

    const result = await handleSlashCommand('/compact', '', {
      db: db as never, config: cfg, session: (await sessions.getById('x3'))!, tenantId: TENANT, scopeKey: SCOPE,
      callLLM: stoppingLLM(stop) as never, signal: stop.signal,
    });

    expect([result?.text, result?.aborted, await ids('x3')]).toEqual([COMPACTION_STOPPED_TEXT, true, before]);
  });

  it('reports a stopped /compact as stopped to the caller of the turn', async () => {
    await createSession('x4', null);
    await insertRows('x4', ROWS, { idBase: 6_000 });
    const cfg = config({ [MODEL]: { contextWindow: MANUAL_COMPACT_WINDOW, maxOutputTokens: SMALL_OUTPUT_ALLOWANCE } });
    const stop = new AbortController();

    const result = await runAgent(
      { text: '/compact', channel: 'telegram', chatId: 'telegram:1', chatType: 'private' } as InboundMessage, {},
      { db: db as never, config: cfg, session: (await sessions.getById('x4'))!, tenantId: TENANT, scopeKey: SCOPE, tools: [], callLLM: stoppingLLM(stop) as never, signal: stop.signal } as AgentContext,
    );

    expect([result.text, result.aborted]).toEqual([COMPACTION_STOPPED_TEXT, true]);
  });
});
