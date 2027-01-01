import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GatewayConfig, ProviderResponse } from '@agw/types';
import { checkAndCompact, compactSession, needsCompaction, estimateTokens, COMPACTION_NOOP_REASONS } from '../compaction.js';
import { MessageRepository } from '../../db/repositories/message.js';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';

const MODEL = 'anthropic/claude-sonnet-4-20250514';
const WINDOW = 100_000;
const SUMMARY_TEXT = '## Active Tasks\n- none\n## Resolved Topics\n- t\n## Key Facts\n- f\n## Current Work\n- w';
const SUMMARY = { text: SUMMARY_TEXT, usage: { inputTokens: 1, outputTokens: 1 } } as unknown as ProviderResponse;
const SUMMARY_ROW_TOKENS = estimateTokens(`[Context Summary — automated summary of earlier conversation, not a user message]\n${SUMMARY_TEXT}`) + 4;
/** Plain words, so the estimator counts ~3.8 chars per token. */
const words = (chars: number) => 'lorem '.repeat(Math.ceil(chars / 6)).slice(0, chars);
const TOOL_CALL = (id: string) => JSON.stringify([{ id, type: 'function', function: { name: 'exec', arguments: '{"cmd":"ls"}' } }]);
const INBOUND_META = JSON.stringify({ channel: 'telegram', sender: 'Sam' });

let db: TestDb;
let repo: MessageRepository;
let workspace: string;
let summarize: ReturnType<typeof vi.fn>;
/** A fresh session per test: the ineffective-prefix memory is process-wide. */
let sid: string;

function config(keepRecentMessages = 10): GatewayConfig {
  return {
    model: { primary: MODEL, fallback: '', fallbackChain: [] },
    agent: { name: 'Test', workspace, compactionThreshold: 0.75, softCompactionThreshold: 0.5, keepRecentMessages },
    models: { capabilities: { 'claude-sonnet-4-20250514': { contextWindow: WINDOW, maxOutputTokens: 1_000 } } },
  } as unknown as GatewayConfig;
}

async function add(role: string, content: string, extra: { toolCalls?: string; toolCallId?: string; metadata?: string; session?: string } = {}): Promise<void> {
  const { session = sid, ...rest } = extra;
  await repo.create({ sessionId: session, tenantId: 'test-tenant', role, content, ...rest });
}

/** A user request followed by `rounds` tool rounds (each returning `output`) and a final answer. */
async function addToolTurn(request: string, rounds: number, output = 'file-a\nfile-b'): Promise<void> {
  await add('user', request);
  for (let i = 0; i < rounds; i++) {
    await add('assistant', '', { toolCalls: TOOL_CALL(`${request}-${i}`) });
    await add('tool', output, { toolCallId: `${request}-${i}` });
  }
  await add('assistant', `done with ${request}`);
}

async function rows(session = sid) {
  return repo.listBySession(session);
}

/** Older rows sized so the rewrite leaves about `spare` tokens beyond the minimum saving, given `retained` tokens kept. */
function olderCharsFor(spare: number, retained: number): number {
  return Math.round(((spare + SUMMARY_ROW_TOKENS + retained * 0.1) / 0.9) * 3.8);
}

beforeEach(async () => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'compaction-retention-')));
  db = createTestDb();
  repo = new MessageRepository(db as never);
  summarize = vi.fn(async () => SUMMARY);
  sid = `s-${crypto.randomUUID()}`;
  await db.run(`INSERT INTO sessions (id, tenant_id, channel, model) VALUES (?, 'test-tenant', 'telegram', ?)`, [sid, MODEL]);
});

afterEach(() => {
  db.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('hard compaction retention', () => {
  it('compacts a four-message session whose earlier turn is huge', async () => {
    await add('user', 'summarise this log');
    await add('assistant', words(40_000));
    await add('user', 'thanks, and now?');
    await add('assistant', 'short answer');

    const result = await compactSession(sid, 'test-tenant', MODEL, db as never, config(), summarize);

    const after = await rows();
    expect([result.compacted, after.map(r => r.content.slice(0, 17))]).toEqual([
      true, ['[Context Summary ', 'thanks, and now?', 'short answer'],
    ]);
  });

  it('relaxes preferred retention when a tiny prefix hides a large completed turn', async () => {
    await add('user', 'hi');
    await add('assistant', 'hello');
    await addToolTurn('big task', 3, words(12_000));
    await add('user', 'latest question');
    await add('assistant', 'latest answer');

    const result = await compactSession(sid, 'test-tenant', MODEL, db as never, config(10), summarize);

    const after = await rows();
    expect([result.compacted, after.map(r => r.content.slice(0, 16))]).toEqual([
      true, ['[Context Summary', 'latest question', 'latest answer'],
    ]);
  });

  it('keeps an active tool turn that is longer than keepRecentMessages intact', async () => {
    await add('user', 'old question');
    await add('assistant', words(40_000));
    await addToolTurn('active', 8);

    await compactSession(sid, 'test-tenant', MODEL, db as never, config(10), summarize);

    const after = await rows();
    expect([after.length, after[1]!.content, after.at(-1)!.content]).toEqual([1 + 18, 'active', 'done with active']);
  });

  it('protects the active turn when keepRecentMessages is zero', async () => {
    await add('user', 'old question');
    await add('assistant', words(40_000));
    await addToolTurn('active', 2);

    await compactSession(sid, 'test-tenant', MODEL, db as never, config(0), summarize);

    const after = await rows();
    expect(after.slice(1).map(r => r.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
  });

  it('protects a user message that itself starts with "[Context Summary"', async () => {
    await add('user', 'old question', { metadata: INBOUND_META });
    await add('assistant', words(40_000));
    await add('user', '[Context Summary] is what I want you to write next', { metadata: INBOUND_META });

    await compactSession(sid, 'test-tenant', MODEL, db as never, config(0), summarize);

    const after = await rows();
    expect(after.map(r => r.content.slice(0, 20))).toEqual(['[Context Summary — a', '[Context Summary] is']);
  });

  it('deletes nothing when the session holds only the active turn', async () => {
    await addToolTurn('active', 3, words(12_000));
    const before = await rows();

    const result = await compactSession(sid, 'test-tenant', MODEL, db as never, config(0), summarize);

    expect([result.compacted, result.reason, (await rows()).map(r => r.id), summarize.mock.calls.length]).toEqual([
      false, COMPACTION_NOOP_REASONS.noSafeBoundary, before.map(r => r.id), 0,
    ]);
  });

  it('skips the rewrite, without a summary call, when the removable rows are too small to matter', async () => {
    await add('user', 'hi');
    await add('assistant', 'hello');
    await add('user', 'current request');
    await add('assistant', words(40_000));
    const before = await rows();

    const result = await compactSession(sid, 'test-tenant', MODEL, db as never, config(0), summarize);

    expect([result.compacted, result.reason, (await rows()).map(r => r.id), summarize.mock.calls.length]).toEqual([
      false, COMPACTION_NOOP_REASONS.noReduction, before.map(r => r.id), 0,
    ]);
  });

  it('keeps the history when the summary the model returns is larger than what it replaces', async () => {
    summarize.mockResolvedValue({ text: words(60_000), usage: { inputTokens: 1, outputTokens: 1 } });
    await add('user', 'old question');
    await add('assistant', words(20_000));
    await add('user', 'current request');
    const before = await rows();

    const result = await compactSession(sid, 'test-tenant', MODEL, db as never, config(0), summarize);

    expect([result.reason, summarize.mock.calls.length, (await rows()).map(r => r.id)]).toEqual([
      COMPACTION_NOOP_REASONS.noReduction, 1, before.map(r => r.id),
    ]);
  });
});

describe('repeated attempts on a prefix whose summary was too large', () => {
  beforeEach(async () => {
    summarize.mockResolvedValue({ text: words(60_000), usage: { inputTokens: 1, outputTokens: 1 } });
    await add('user', 'old question');
    await add('assistant', words(40_000));
    await add('user', 'current request');
  });

  it('does not pay for the same pre-turn summary twice', async () => {
    await checkAndCompact(sid, MODEL, db as never, config(0), summarize, 'test-tenant', undefined, { overheadTokens: 90_000 });

    const second = await checkAndCompact(sid, MODEL, db as never, config(0), summarize, 'test-tenant', undefined, { overheadTokens: 90_000 });

    expect([second.reason, summarize.mock.calls.length]).toEqual([COMPACTION_NOOP_REASONS.noReduction, 1]);
  });

  it('tries again once the removable rows were shortened in place', async () => {
    await checkAndCompact(sid, MODEL, db as never, config(0), summarize, 'test-tenant', undefined, { overheadTokens: 90_000 });
    await db.run('UPDATE messages SET content = ? WHERE session_id = ? AND role = ?', [words(36_000), sid, 'assistant']);

    await checkAndCompact(sid, MODEL, db as never, config(0), summarize, 'test-tenant', undefined, { overheadTokens: 90_000 });

    expect(summarize.mock.calls.length).toBe(2);
  });

  it('still lets forced recovery try again', async () => {
    await checkAndCompact(sid, MODEL, db as never, config(0), summarize, 'test-tenant', undefined, { overheadTokens: 90_000 });

    await compactSession(sid, 'test-tenant', MODEL, db as never, config(0), summarize);

    expect(summarize.mock.calls.length).toBe(2);
  });
});

describe('post-compaction file restoration', () => {
  it('restores no more file content than the rewrite saved', async () => {
    fs.writeFileSync(path.join(workspace, 'notes.txt'), words(5_000));
    await db.run(`INSERT INTO tool_calls (id, session_id, tenant_id, tool_name, arguments) VALUES ('tc1', ?, 'test-tenant', 'read_file', '{"path":"notes.txt"}')`, [sid]);
    await add('user', 'old question');
    await add('assistant', words(7_600));
    await add('user', 'current request');
    await add('assistant', words(34_000));

    const result = await compactSession(sid, 'test-tenant', MODEL, db as never, config(0), summarize);

    const restored = (await rows()).at(-1)!;
    expect([result.compacted, restored.content.startsWith('[Restored Files'), result.tokensAfter! <= result.tokensBefore! * 0.9]).toEqual([true, true, true]);
  });

  it('counts paths and wrappers when the spare budget is tight and paths are long', async () => {
    const dir = path.join('a-rather-long-directory-name-for-testing-restoration'.repeat(3), 'nested-folder-with-another-long-name'.repeat(2));
    fs.mkdirSync(path.join(workspace, dir), { recursive: true });
    await Promise.all(['one', 'two', 'three', 'four', 'five'].map(async (name, i) => {
      fs.writeFileSync(path.join(workspace, dir, `${name}.txt`), words(100));
      await db.run(`INSERT INTO tool_calls (id, session_id, tenant_id, tool_name, arguments) VALUES (?, ?, 'test-tenant', 'read_file', ?)`, [`tc${i}`, sid, JSON.stringify({ path: path.join(dir, `${name}.txt`) })]);
    }));
    await add('user', 'old question');
    await add('assistant', words(olderCharsFor(300, 9_000)));
    await add('user', 'current request');
    await add('assistant', words(9_000 * 3.8));

    const result = await compactSession(sid, 'test-tenant', MODEL, db as never, config(0), summarize);

    expect([result.compacted, result.tokensAfter! <= result.tokensBefore! * 0.9]).toEqual([true, true]);
  });
});

describe('request overhead budget', () => {
  it('does not rewrite, on any attempt, when the overhead alone fills the window', async () => {
    await add('user', 'old question');
    await add('assistant', words(40_000));
    await add('user', 'current');
    const before = await rows();

    const first = await checkAndCompact(sid, MODEL, db as never, config(), summarize, 'test-tenant', null, { overheadTokens: WINDOW });
    const forced = await compactSession(sid, 'test-tenant', MODEL, db as never, config(), summarize, null, { overheadTokens: WINDOW + 1 });

    expect([first.reason, forced.reason, (await rows()).map(r => r.id)]).toEqual([
      COMPACTION_NOOP_REASONS.overheadExceedsWindow, COMPACTION_NOOP_REASONS.overheadExceedsWindow, before.map(r => r.id),
    ]);
  });

  it('compacts a small history when the measured overhead leaves little room', async () => {
    await add('user', 'old question');
    await add('assistant', words(40_000));
    await add('user', 'current');

    const result = await checkAndCompact(sid, MODEL, db as never, config(), summarize, 'test-tenant', null, { overheadTokens: 90_000 });

    expect([result.compacted, result.method]).toEqual([true, 'llm-summary']);
  });

  it('needsCompaction keeps the 8k default overhead when none is measured', async () => {
    await add('user', words(38_000));

    const check = await needsCompaction(sid, MODEL, db as never, config());

    expect([check.needed, check.threshold, check.tokens]).toEqual([false, (WINDOW - 8_000) * 0.75, estimateTokens(words(38_000)) + 4]);
  });
});
