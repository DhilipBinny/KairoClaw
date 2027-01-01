/**
 * #349 — compaction uses the session notes only when they cover everything it
 * removes, and keeps the extraction cursor in step with the rewritten ids.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import type { ChatArgs, GatewayConfig, InboundMessage, ProviderResponse } from '@agw/types';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { SQLiteAdapter, runMigrations } from '../../db/index.js';
import { MessageRepository, type MessageRow } from '../../db/repositories/message.js';
import { SessionRepository } from '../../db/repositories/session.js';
import { compactSession, checkAndCompact } from '../compaction.js';
import { registerSessionRoutes } from '../../routes/sessions.js';
import { handleSlashCommand } from '../slash-commands.js';
import { maybeExtractToProfile } from '../auto-memory.js';
import { runSessionEndExtraction } from '../session-end-extraction.js';
import { runAgent, type AgentContext } from '../loop.js';
import {
  getSessionMemoryPath, withSessionExtraction, extractAndSaveSessionMemory, SESSION_MEMORY_TEMPLATE, type SessionMemoryState,
} from '../session-memory.js';

vi.mock('../auto-memory.js', () => ({ maybeExtractToProfile: vi.fn(async () => {}) }));
/** The real profile step, for tests that check what it reads. */
const { maybeExtractToProfile: realProfileExtraction } = await vi.importActual<typeof import('../auto-memory.js')>('../auto-memory.js');

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'db', 'migrations');
const SCOPE = 'user-1';
const MODEL = 'test-model';
const TENANT = 'test-tenant';
const KEEP = 4;
const ROWS = 16;
/** Long enough that 16 rows pass the hard threshold of the small test window below. */
const BODY = 'x'.repeat(600);
/**
 * Pre-turn compaction budgets history against the window minus the measured
 * request (prompt + reply allowance). With this window and allowance the
 * 16-row history is over the hard threshold yet the request alone still fits.
 */
const SMALL_WINDOW = 5_000;
const SMALL_OUTPUT_ALLOWANCE = 1_000;
/** `/compact` measures no request, so it budgets with the fixed default overhead and needs a larger window. */
const MANUAL_COMPACT_WINDOW = 10_000;
const GROWN_INPUT_TOKENS = 5_000;
const THINKING = JSON.stringify([{ thinking: 'Check the totals first', signature: 'sig-xyz' }]);
/** Pushes the notes past the 12,000-character compaction limit but under the 20,000 write cap. */
const OVERSIZED_NOTES_LINES = 1_400;
const NOTES = SESSION_MEMORY_TEMPLATE.replace('(No activity yet)', 'Drafting the report').replace('(No entries)', '- began');
const SUMMARY = '## Active Tasks\n- report\n## Resolved Topics\n- none\n## Key Facts\n- f\n## Current Work\n- w';

type Db = TestDb | SQLiteAdapter;

let workspace: string;
let db: Db;

function config(contextWindow = SMALL_WINDOW): GatewayConfig {
  return {
    model: { primary: MODEL, fallback: '', fallbackChain: [] },
    models: { capabilities: { [MODEL]: { contextWindow, maxOutputTokens: SMALL_OUTPUT_ALLOWANCE } } },
    agent: {
      name: 'Test', workspace, maxToolRounds: 5,
      compactionThreshold: 0.75, softCompactionThreshold: 0.5, keepRecentMessages: KEEP,
      routing: { enabled: false }, sessionMemory: {},
    },
    gateway: { port: 3000, host: '0.0.0.0', token: '' },
    providers: {},
  } as unknown as GatewayConfig;
}

function reply(text: string, inputTokens = 1): ProviderResponse {
  return { text, usage: { inputTokens, outputTokens: 1 } } as unknown as ProviderResponse;
}

/** Notes for memory calls, a structured summary for compaction calls. */
function llm(memoryText = NOTES): ReturnType<typeof vi.fn> {
  return vi.fn(async (args: ChatArgs) => reply(args.purpose === 'memory' ? memoryText : SUMMARY));
}

async function createSession(target: Db, state: SessionMemoryState | null): Promise<void> {
  const metadata = JSON.stringify(state ? { sessionMemory: state } : {});
  await target.run(`INSERT INTO sessions (id, tenant_id, channel, model, metadata) VALUES ('s1', ?, 'telegram', ?, ?)`, [TENANT, MODEL, metadata]);
}

/** Inserts rows with explicit ids, in time order. */
async function insertRows(target: Db, ids: number[]): Promise<void> {
  const base = Date.parse('2026-01-01T00:00:00Z');
  for (const [i, id] of ids.entries()) {
    await target.run(
      `INSERT INTO messages (id, session_id, tenant_id, role, content, created_at) VALUES (?, 's1', ?, ?, ?, ?)`,
      [id, TENANT, i % 2 === 0 ? 'user' : 'assistant', `message ${id} ${BODY}`, new Date(base + i * 1_000).toISOString()],
    );
  }
}

function sequence(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i + 1);
}

function writeNotes(content = NOTES): void {
  const file = getSessionMemoryPath(workspace, SCOPE, 's1');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function notesExist(): boolean {
  return fs.existsSync(getSessionMemoryPath(workspace, SCOPE, 's1'));
}

function verified(cursor: number): SessionMemoryState {
  return { lastExtractedMessageId: cursor, tokensAtLastExtraction: 100, extractionCount: 2, coverageVersion: 2 };
}

async function savedState(target: Db = db): Promise<SessionMemoryState> {
  const row = await new SessionRepository(target as never).getById('s1');
  return JSON.parse(row!.metadata).sessionMemory;
}

async function rows(target: Db = db): Promise<MessageRow[]> {
  return new MessageRepository(target as never).listBySession('s1');
}

/** New id of the row that held `message N` before the rewrite. */
async function newIdOf(n: number): Promise<number> {
  return (await rows()).find(r => r.content.startsWith(`message ${n} `))!.id;
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

/**
 * Let every continuation that is already runnable finish. The test database
 * and the notes files are synchronous, so in-memory work that is not waiting
 * on a lock or a provider completes before this resolves.
 */
function drainRunnableWork(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

async function sessionRoutes(target: Db): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorateRequest('ctx', null);
  app.addHook('preHandler', async (request) => {
    Object.assign(request, { ctx: { db: target, config: config() }, tenantId: TENANT, user: { id: 'admin-1', role: 'admin' } });
  });
  await app.register(registerSessionRoutes);
  await app.ready();
  return app;
}

function compact(callLLM: ReturnType<typeof vi.fn>, target: Db = db) {
  return compactSession('s1', TENANT, MODEL, target as never, config(), callLLM as never, SCOPE);
}

beforeEach(() => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'compaction-coverage-')));
  db = createTestDb();
});

afterEach(() => {
  db.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('compaction with covering notes', () => {
  it('uses the notes as the summary without any LLM call', async () => {
    await createSession(db, verified(14));
    await insertRows(db, sequence(ROWS));
    writeNotes();
    const callLLM = llm();

    const result = await compact(callLLM);

    expect([result.method, callLLM.mock.calls.length]).toEqual(['session-memory', 0]);
  });

  it('moves the cursor onto the new id of the last covered kept row', async () => {
    await createSession(db, verified(14));
    await insertRows(db, sequence(ROWS));
    writeNotes();

    await compact(llm());

    expect(await savedState()).toEqual({ ...verified(14), lastExtractedMessageId: await newIdOf(14) });
  });

  it('does not use notes too long to fit the compaction summary whole', async () => {
    const longNotes = NOTES + '\n- detail '.repeat(OVERSIZED_NOTES_LINES);
    await createSession(db, verified(14));
    await insertRows(db, sequence(ROWS));
    writeNotes(longNotes);

    const result = await compact(llm(longNotes));

    expect(result.method).toBe('llm-summary');
  });

  it('remaps only the contiguous covered run when kept ids are out of order', async () => {
    await createSession(db, verified(50));
    await insertRows(db, [...sequence(12), 20, 60, 30, 70]);
    writeNotes();

    await compact(llm());

    expect((await savedState()).lastExtractedMessageId).toBe(await newIdOf(20));
  });
});

describe('compaction with stale notes', () => {
  it('catches the notes up before using them', async () => {
    await createSession(db, verified(5));
    await insertRows(db, sequence(ROWS));
    writeNotes();
    const callLLM = llm();

    const result = await compact(callLLM);

    expect([result.method, callLLM.mock.calls.map(c => (c[0] as ChatArgs).purpose)]).toEqual(['session-memory', ['memory']]);
  });

  it('falls back to an LLM summary when the catch-up cannot cover the removed rows', async () => {
    await createSession(db, verified(5));
    await insertRows(db, sequence(ROWS));
    writeNotes();
    const callLLM = llm('not valid notes');

    const result = await compact(callLLM);

    expect([result.method, callLLM.mock.calls.map(c => (c[0] as ChatArgs).purpose)]).toEqual(['llm-summary', ['memory', 'compaction']]);
  });

  it('does not trust a cursor saved before coverage was tracked', async () => {
    await createSession(db, { lastExtractedMessageId: 14, tokensAtLastExtraction: 100, extractionCount: 2 });
    await insertRows(db, sequence(ROWS));
    writeNotes();
    const callLLM = llm('not valid notes');

    const result = await compact(callLLM);

    expect(result.method).toBe('llm-summary');
  });

  it('leaves the fallback summary as the first row the next extraction reads', async () => {
    await createSession(db, verified(5));
    await insertRows(db, sequence(ROWS));
    writeNotes();
    await compact(llm('not valid notes'));
    const callLLM = llm();

    await extractAndSaveSessionMemory({ sessionId: 's1', scopeKey: SCOPE, db: db as never, config: config(), currentTokens: 1_000, callLLM: callLLM as never });

    const prompt = (callLLM.mock.calls[0]![0] as ChatArgs).messages[0]!.content as string;
    expect([prompt.includes('[User]: [Context Summary'), prompt.includes('(empty — first extraction)')]).toEqual([true, true]);
  });

  it('resets the cursor and retires the old notes after a fallback summary', async () => {
    await createSession(db, verified(5));
    await insertRows(db, sequence(ROWS));
    writeNotes();

    await compact(llm('not valid notes'));

    expect([await savedState(), notesExist()]).toEqual([
      { lastExtractedMessageId: 0, tokensAtLastExtraction: 0, extractionCount: 2, coverageVersion: 2 },
      false,
    ]);
  });
});

describe('compaction state save', () => {
  it('rolls back the rewrite when the new state cannot be saved', async () => {
    const real = new SQLiteAdapter(':memory:');
    await runMigrations(real, MIGRATIONS_DIR);
    await real.run(`INSERT INTO tenants (id, name, slug) VALUES (?, 'Test', 'test')`, [TENANT]);
    await createSession(real, verified(14));
    await insertRows(real, sequence(ROWS));
    writeNotes();
    const failSave = vi.spyOn(SessionRepository.prototype, 'updateMetadata').mockRejectedValueOnce(new Error('disk full'));

    await expect(compact(llm(), real)).rejects.toThrow('disk full');

    failSave.mockRestore();
    expect([(await rows(real)).map(r => r.id), await savedState(real)]).toEqual([sequence(ROWS), verified(14)]);
    real.close();
  });

  it('keeps a background extraction from saving a cursor for the replaced ids', async () => {
    await createSession(db, verified(14));
    await insertRows(db, sequence(ROWS));
    writeNotes();
    const provider = deferred<ProviderResponse>();
    const slowLLM = vi.fn(() => provider.promise);
    const background = withSessionExtraction('s1', () => extractAndSaveSessionMemory({
      sessionId: 's1', scopeKey: SCOPE, db: db as never, config: config(), currentTokens: 1_000, callLLM: slowLLM as never,
    }));
    await vi.waitFor(() => expect(slowLLM).toHaveBeenCalledOnce());

    const compaction = compact(llm());
    await drainRunnableWork();
    provider.resolve(reply(NOTES));
    await Promise.all([background, compaction]);

    expect((await savedState()).lastExtractedMessageId).toBe(await newIdOf(ROWS));
  });
});

describe('manual /compact', () => {
  it('compacts with the database, memory scope and notes coverage', async () => {
    await createSession(db, verified(14));
    await insertRows(db, sequence(ROWS));
    writeNotes();
    const session = (await new SessionRepository(db as never).getById('s1'))!;
    const callLLM = llm();

    const result = await handleSlashCommand('/compact', '', { db: db as never, config: config(MANUAL_COMPACT_WINDOW), session, tenantId: TENANT, scopeKey: SCOPE, callLLM: callLLM as never });

    expect([result!.text.includes('(session-memory)'), callLLM.mock.calls.length, (await savedState()).lastExtractedMessageId])
      .toEqual([true, 0, await newIdOf(14)]);
  });
});

describe('compaction inside a turn', () => {
  /** Chat replies, a summary for compaction, and rejected notes for memory calls (recorded). */
  function turnLLM(memoryPrompts: string[], overflowFirst: boolean) {
    let chatCalls = 0;
    return async (args: ChatArgs) => {
      if (args.purpose === 'memory') { memoryPrompts.push(args.messages[0]!.content as string); return reply('not valid notes'); }
      if (args.purpose === 'compaction') return reply(SUMMARY);
      chatCalls++;
      if (overflowFirst && chatCalls === 1) throw new Error('prompt is too long');
      return reply('done', GROWN_INPUT_TOKENS);
    };
  }

  async function runTurn(cfg: GatewayConfig, callLLM: (args: ChatArgs) => Promise<ProviderResponse>): Promise<void> {
    const session = (await new SessionRepository(db as never).getById('s1'))!;
    await runAgent({ text: 'continue', channel: 'telegram', chatId: 'telegram:1', chatType: 'private' } as InboundMessage, {}, {
      db: db as never, config: cfg, session, tenantId: TENANT, scopeKey: SCOPE, model: MODEL, tools: [], callLLM,
    } as AgentContext);
    // Turn-end extraction is queued on the guard before runAgent returns.
    await withSessionExtraction('s1', async () => {});
  }

  it('reloads the extraction state the reactive rewrite saved', async () => {
    await createSession(db, { ...verified(5), tokensAtLastExtraction: 1_000_000_000 });
    await insertRows(db, sequence(ROWS));
    const prompts: string[] = [];

    await runTurn({ ...config(), models: { capabilities: {} } } as GatewayConfig, turnLLM(prompts, true));

    // Prompt 0 is the catch-up during compaction; prompt 1 is turn-end extraction from the reset cursor.
    expect([prompts.length, prompts[1]!.includes('[User]: [Context Summary'), prompts[1]!.includes('message 1 ')]).toEqual([2, true, false]);
  });

  it('reads the extraction state saved by pre-turn compaction', async () => {
    await createSession(db, { ...verified(5), tokensAtLastExtraction: 1_000_000_000 });
    await insertRows(db, sequence(ROWS));
    const prompts: string[] = [];

    await runTurn(config(), turnLLM(prompts, false));

    const rewritten = (await rows())[0]!.content.startsWith('[Context Summary');
    expect([rewritten, prompts.length, prompts[1]!.includes('[User]: [Context Summary'), prompts[1]!.includes('message 1 ')]).toEqual([true, 2, true, false]);
  });

  it('lets a below-threshold turn check proceed while a background extraction is blocked', async () => {
    await createSession(db, verified(2));
    await insertRows(db, [1, 2]);
    const provider = deferred();
    const background = withSessionExtraction('s1', () => provider.promise);

    const outcome = await Promise.race([
      checkAndCompact('s1', MODEL, db as never, config(), llm() as never, TENANT, SCOPE).then(r => r.compacted),
      drainRunnableWork().then(() => 'waited for the guard'),
    ]);
    provider.resolve();
    await background;

    expect(outcome).toBe(false);
  });
});

describe('compaction and other session writers', () => {
  it('keeps the metadata lock until the rewrite transaction commits', async () => {
    await createSession(db, verified(14));
    await insertRows(db, sequence(ROWS));
    writeNotes();
    const atCommit = deferred();
    const commit = deferred();
    const base = db as TestDb;
    const txDb = { ...base, transaction: async <T>(fn: () => Promise<T>) => { const r = await fn(); atCommit.resolve(); await commit.promise; return r; } };
    let renamedBeforeCommit = false;

    const compaction = compact(llm(), txDb as TestDb);
    await atCommit.promise;
    const rename = new SessionRepository(db as never).mutateMetadata('s1', (meta) => { meta.title = 'Q3'; renamedBeforeCommit = true; });
    await drainRunnableWork();
    const ranEarly = renamedBeforeCommit;
    commit.resolve();
    await Promise.all([compaction, rename]);

    const meta = JSON.parse((await new SessionRepository(db as never).getById('s1'))!.metadata);
    expect([ranEarly, meta.title, meta.sessionMemory.lastExtractedMessageId]).toEqual([false, 'Q3', await newIdOf(14)]);
  });

  it('does not let a message deletion during a blocked summary be undone', async () => {
    await createSession(db, verified(5));
    await insertRows(db, sequence(ROWS));
    writeNotes();
    const summary = deferred<ProviderResponse>();
    const callLLM = vi.fn(async (args: ChatArgs) => (args.purpose === 'memory' ? reply('not valid notes') : summary.promise));
    const app = await sessionRoutes(db);

    const compaction = compact(callLLM);
    await vi.waitFor(() => expect(callLLM).toHaveBeenCalledTimes(2));
    const deletion = app.inject({ method: 'DELETE', url: '/api/v1/sessions/s1/messages/14' });
    await drainRunnableWork();
    summary.resolve(reply(SUMMARY));
    await compaction;
    const response = await deletion;
    await app.close();

    // The rewrite renumbered the rows, so the stale delete is refused rather than applied or undone.
    const remaining = (await rows()).filter(r => r.content.startsWith('message 14 '));
    expect([response.statusCode, remaining.length]).toEqual([409, 1]);
  });
});

describe('compaction and /reset', () => {
  it('does not let /reset during a blocked summary be undone', async () => {
    await createSession(db, verified(5));
    await insertRows(db, sequence(ROWS));
    writeNotes();
    const summary = deferred<ProviderResponse>();
    const callLLM = vi.fn(async (args: ChatArgs) => (args.purpose === 'memory' ? reply('not valid notes') : summary.promise));
    const session = (await new SessionRepository(db as never).getById('s1'))!;

    const compaction = compact(callLLM);
    await vi.waitFor(() => expect(callLLM).toHaveBeenCalledTimes(2));
    const reset = handleSlashCommand('/reset', '', { db: db as never, config: config(), session, tenantId: TENANT, scopeKey: SCOPE });
    await drainRunnableWork();
    summary.resolve(reply(SUMMARY));
    await Promise.all([compaction, reset]);

    expect(await rows()).toEqual([]);
  });
});

describe('compaction coverage edge cases', () => {
  it('treats a state without a valid cursor as uncovered', async () => {
    await createSession(db, { coverageVersion: 2, extractionCount: 1, tokensAtLastExtraction: 100 } as unknown as SessionMemoryState);
    await insertRows(db, sequence(ROWS));
    writeNotes();

    const result = await compact(llm('not valid notes'));

    expect(result.method).toBe('llm-summary');
  });

  it('rebuilds from the fallback summary even when the old notes could not be removed', async () => {
    await createSession(db, verified(5));
    await insertRows(db, sequence(ROWS));
    writeNotes();
    const removal = vi.spyOn(fs, 'rmSync').mockImplementation(() => { throw new Error('permission denied'); });
    await compact(llm('not valid notes'));
    removal.mockRestore();
    const callLLM = llm();

    await extractAndSaveSessionMemory({ sessionId: 's1', scopeKey: SCOPE, db: db as never, config: config(), currentTokens: 1_000, callLLM: callLLM as never });

    const prompt = (callLLM.mock.calls[0]![0] as ChatArgs).messages[0]!.content as string;
    expect([notesExist(), prompt.includes('(empty — first extraction)'), prompt.includes('Drafting the report')]).toEqual([true, true, false]);
  });

  it('keeps signed thinking on a kept row and remaps the cursor onto it', async () => {
    await createSession(db, verified(14));
    await insertRows(db, sequence(ROWS));
    await db.run('UPDATE messages SET thinking_blocks = ? WHERE id = 14', [THINKING]);
    writeNotes();

    await compact(llm());

    const kept = (await rows()).find(r => r.content.startsWith('message 14 '))!;
    expect([kept.thinking_blocks, (await savedState()).lastExtractedMessageId]).toEqual([THINKING, kept.id]);
  });
});

describe('destructive history edits', () => {
  /** The default (large) window, so the turn itself never compacts. */
  const largeWindow = () => ({ ...config(), models: { capabilities: {} } } as unknown as GatewayConfig);

  /** Runs one ordinary turn and returns the chat request's system prompt and messages as text. */
  async function nextRequest(): Promise<string> {
    const seen: string[] = [];
    const callLLM = async (args: ChatArgs) => {
      if (args.purpose !== 'memory') seen.push(JSON.stringify([args.systemPrompt, args.messages]));
      return reply('done');
    };
    const session = (await new SessionRepository(db as never).getById('s1'))!;
    await runAgent({ text: 'continue', channel: 'telegram', chatId: 'telegram:1', chatType: 'private' } as InboundMessage, {}, {
      db: db as never, config: largeWindow(), session, tenantId: TENANT, scopeKey: SCOPE, model: MODEL, tools: [], callLLM,
    } as AgentContext);
    await withSessionExtraction('s1', async () => {});
    return seen[0]!;
  }

  /** The prompt the next extraction sends. */
  async function nextExtractionInput(): Promise<string> {
    const callLLM = llm();
    await extractAndSaveSessionMemory({ sessionId: 's1', scopeKey: SCOPE, db: db as never, config: config(), currentTokens: 1_000, callLLM: callLLM as never });
    return (callLLM.mock.calls[0]![0] as ChatArgs).messages[0]!.content as string;
  }

  it('keeps the notes out of the next prompt and extraction after /reset, even when the file stays', async () => {
    await createSession(db, verified(14));
    await insertRows(db, sequence(ROWS));
    writeNotes();
    const session = (await new SessionRepository(db as never).getById('s1'))!;
    const removal = vi.spyOn(fs, 'rmSync').mockImplementation(() => { throw new Error('permission denied'); });
    await handleSlashCommand('/reset', '', { db: db as never, config: config(), session, tenantId: TENANT, scopeKey: SCOPE });
    removal.mockRestore();

    const request = await nextRequest();
    const extraction = await nextExtractionInput();

    expect([notesExist(), request.includes('Drafting the report'), request.includes('message 1 '), extraction.includes('Drafting the report'), extraction.includes('message 1 ')])
      .toEqual([true, false, false, false, false]);
  });

  it('retires the notes and their coverage when deleted messages were covered', async () => {
    await createSession(db, verified(14));
    await insertRows(db, sequence(ROWS));
    writeNotes();
    const app = await sessionRoutes(db);

    const response = await app.inject({ method: 'DELETE', url: '/api/v1/sessions/s1/messages/13' });
    await app.close();
    const afterDelete = [response.statusCode, notesExist(), (await savedState()).lastExtractedMessageId];
    const request = await nextRequest();
    const extraction = await nextExtractionInput();

    expect([...afterDelete, request.includes('Drafting the report'), extraction.includes('message 13 '), extraction.includes('Drafting the report')])
      .toEqual([200, false, 0, false, false, false]);
  });

  it('keeps superseded notes out of session-end profile extraction when their removal failed', async () => {
    await createSession(db, verified(14));
    await insertRows(db, sequence(ROWS));
    writeNotes();
    const app = await sessionRoutes(db);
    const removal = vi.spyOn(fs, 'rmSync').mockImplementation(() => { throw new Error('permission denied'); });
    await app.inject({ method: 'DELETE', url: '/api/v1/sessions/s1/messages/13' });
    removal.mockRestore();
    await app.close();
    vi.mocked(maybeExtractToProfile).mockImplementationOnce(realProfileExtraction);
    // Re-extraction fails, so the old notes file is still on disk.
    const callLLM = llm('not valid notes');

    await runSessionEndExtraction({ sessionId: 's1', channel: 'telegram', scopeKey: SCOPE, db: db as never, config: config(), callLLM: callLLM as never });

    const seen = JSON.stringify(callLLM.mock.calls);
    expect([notesExist(), seen.includes('Drafting the report')]).toEqual([true, false]);
  });

  it('keeps the notes when only messages after the cursor were deleted', async () => {
    await createSession(db, verified(14));
    await insertRows(db, sequence(ROWS));
    writeNotes();
    const app = await sessionRoutes(db);

    await app.inject({ method: 'DELETE', url: '/api/v1/sessions/s1/messages/15' });
    await app.close();

    expect([notesExist(), await savedState(), (await nextRequest()).includes('Drafting the report')]).toEqual([true, verified(14), true]);
  });

  it('still injects the notes of a session saved before cursors were recorded', async () => {
    await createSession(db, null);
    await insertRows(db, [1, 2]);
    writeNotes();

    expect((await nextRequest()).includes('Drafting the report')).toBe(true);
  });
});
