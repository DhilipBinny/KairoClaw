/**
 * #348 — the extraction cursor must only cover rows the extractor actually saw.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GatewayConfig, ChatArgs, ProviderResponse } from '@agw/types';
import type { MessageRow, MessageLister } from '../interfaces.js';
import {
  formatMessagesForExtraction,
  extractSessionMemory,
  shouldExtractSessionMemory,
  getSessionMemoryPath,
  SESSION_MEMORY_TEMPLATE,
  type SessionMemoryState,
} from '../session-memory.js';
import { SESSION_MEMORY_BATCH_MAX_CHARS, SESSION_MEMORY_COVERAGE_VERSION } from '../constants.js';

const SESSION = 'sess-1';
const VALID_NOTES = SESSION_MEMORY_TEMPLATE.replace('(No activity yet)', 'Working on the report').replace('(No entries)', '- started');
const NEWER_NOTES = VALID_NOTES.replace('Working on the report', 'Report finished');
/** Rendered as `[User]: row-N xxx…` — about 500 characters, so a batch holds a few dozen rows. */
const ROW_BODY = 'x'.repeat(480);
/** More rows than three full batches can hold. */
const BACKLOG_ROWS = 140;

let workspace: string;

beforeEach(() => { workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-batches-')); });
afterEach(() => { fs.rmSync(workspace, { recursive: true, force: true }); });

function row(id: number, over: Partial<MessageRow> = {}): MessageRow {
  return {
    id, session_id: SESSION, tenant_id: 't', role: 'user', content: `row-${id} ${ROW_BODY}`,
    tool_calls: null, tool_call_id: null, metadata: null, created_at: '2026-01-01T00:00:00Z', ...over,
  };
}

function rows(count: number): MessageRow[] {
  return Array.from({ length: count }, (_, i) => row(i + 1));
}

/** In-memory lister with the repository's contract: rows after the cursor, in id order. */
function lister(all: MessageRow[]): MessageLister & { listSinceId: ReturnType<typeof vi.fn> } {
  return {
    listBySession: async () => all,
    listSinceId: vi.fn(async (_s: string, since: number) => all.filter(r => r.id > since)),
  };
}

function config(sessionMemory: Record<string, unknown> = {}): GatewayConfig {
  return {
    agent: { workspace, sessionMemory },
    model: { primary: 'test-model', fallback: '', fallbackChain: [] },
  } as unknown as GatewayConfig;
}

const ok = async (): Promise<ProviderResponse> => ({ text: VALID_NOTES } as ProviderResponse);

function state(over: Partial<SessionMemoryState> = {}): SessionMemoryState {
  return { lastExtractedMessageId: 0, tokensAtLastExtraction: 0, extractionCount: 0, ...over };
}

function writeNotes(): void {
  const file = getSessionMemoryPath(workspace, null, SESSION);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, VALID_NOTES);
}

function promptOf(callLLM: ReturnType<typeof vi.fn>, call: number): string {
  return (callLLM.mock.calls[call]![0] as ChatArgs).messages[0]!.content as string;
}

describe('formatMessagesForExtraction', () => {
  it('stops the cursor at the last row that fit', () => {
    const lineLength = formatMessagesForExtraction([row(1)]).text.length;

    const batch = formatMessagesForExtraction(rows(5), lineLength * 2 + 1);

    expect([batch.lastIncludedId, batch.includedCount, batch.hasMore]).toEqual([2, 2, true]);
  });

  it('counts the separator between lines against the budget', () => {
    const lineLength = formatMessagesForExtraction([row(1)]).text.length;

    const batch = formatMessagesForExtraction(rows(2), lineLength * 2);

    expect([batch.lastIncludedId, batch.text.length]).toEqual([1, lineLength]);
  });

  it('never lets an oversized tool id push a row past the budget', () => {
    const toolRow = row(1, { role: 'tool', tool_call_id: 'id'.repeat(50_000), content: 'result' });

    const batch = formatMessagesForExtraction([toolRow, row(2)], 300);

    expect([batch.text.length <= 300, batch.lastIncludedId, batch.hasMore]).toEqual([true, 1, true]);
  });

  it('caps a huge tool-name list so the row still fits a normal batch', () => {
    const calls = JSON.stringify(Array.from({ length: 5_000 }, (_, i) => ({ function: { name: `tool_${i}` } })));
    const assistant = row(1, { role: 'assistant', content: 'calling', tool_calls: calls });

    const batch = formatMessagesForExtraction([assistant, row(2)]);

    expect([batch.includedCount, batch.text.length < SESSION_MEMORY_BATCH_MAX_CHARS]).toEqual([2, true]);
  });

  it('always includes one row when the budget is positive', () => {
    const batch = formatMessagesForExtraction([row(1)], 10);

    expect([batch.includedCount, batch.text.length]).toEqual([1, 10]);
  });
});

describe('extractSessionMemory batches', () => {
  it('leaves the backlog pending with the cursor at the last extracted row', async () => {
    const callLLM = vi.fn(ok);

    const result = await extractSessionMemory({
      sessionId: SESSION, scopeKey: null, messageLister: lister(rows(BACKLOG_ROWS)),
      config: config(), state: state(), currentTokens: 50_000, callLLM,
    });

    const lastSent = promptOf(callLLM, 2).match(/row-(\d+) /g)!.at(-1)!;
    expect([callLLM.mock.calls.length, result.pending, `row-${result.lastExtractedMessageId} `]).toEqual([3, true, lastSent]);
  });

  it('starts the next run at the first row the previous run left out', async () => {
    const messageLister = lister(rows(BACKLOG_ROWS));
    const first = await extractSessionMemory({
      sessionId: SESSION, scopeKey: null, messageLister, config: config(), state: state(), currentTokens: 50_000, callLLM: ok,
    });
    const callLLM = vi.fn(ok);

    await extractSessionMemory({
      sessionId: SESSION, scopeKey: null, messageLister, config: config(), state: first, currentTokens: 50_000, callLLM,
    });

    expect(promptOf(callLLM, 0)).toContain(`[User]: row-${first.lastExtractedMessageId + 1} `);
  });

  it('keeps the first batch cursor when the second provider call throws', async () => {
    const callLLM = vi.fn(ok).mockImplementationOnce(ok).mockRejectedValueOnce(new Error('provider down'));

    const result = await extractSessionMemory({
      sessionId: SESSION, scopeKey: null, messageLister: lister(rows(BACKLOG_ROWS)),
      config: config(), state: state(), currentTokens: 50_000, callLLM,
    });

    const lastOfFirstBatch = Number(promptOf(callLLM, 0).match(/row-(\d+) /g)!.at(-1)!.slice(4, -1));
    expect([result.lastExtractedMessageId, result.pending, result.extractionCount]).toEqual([lastOfFirstBatch, true, 1]);
  });

  it('drains a small backlog in one call and records the token count', async () => {
    const result = await extractSessionMemory({
      sessionId: SESSION, scopeKey: null, messageLister: lister(rows(3)),
      config: config(), state: state(), currentTokens: 9_000, callLLM: ok,
    });

    expect(result).toEqual({
      lastExtractedMessageId: 3, tokensAtLastExtraction: 9_000, extractionCount: 1, coverageVersion: SESSION_MEMORY_COVERAGE_VERSION,
    });
  });

  it('rebuilds from the start when the saved cursor has no notes file', async () => {
    const messageLister = lister(rows(3));

    const result = await extractSessionMemory({
      sessionId: SESSION, scopeKey: null, messageLister, config: config(),
      state: state({ lastExtractedMessageId: 2, extractionCount: 4, coverageVersion: SESSION_MEMORY_COVERAGE_VERSION }),
      currentTokens: 9_000, callLLM: ok,
    });

    expect([messageLister.listSinceId.mock.calls[0]![1], result.lastExtractedMessageId]).toEqual([0, 3]);
  });

  it('rebuilds from the start when the saved cursor is malformed', async () => {
    writeNotes();
    const messageLister = lister(rows(3));

    const result = await extractSessionMemory({
      sessionId: SESSION, scopeKey: null, messageLister, config: config(),
      state: { coverageVersion: SESSION_MEMORY_COVERAGE_VERSION, extractionCount: 1 } as unknown as SessionMemoryState,
      currentTokens: 9_000, callLLM: ok,
    });

    expect([messageLister.listSinceId.mock.calls[0]![1], result.lastExtractedMessageId]).toEqual([0, 3]);
  });

  it('does not certify coverage when continuing an unversioned cursor', async () => {
    writeNotes();

    const result = await extractSessionMemory({
      sessionId: SESSION, scopeKey: null, messageLister: lister(rows(3)), config: config(),
      state: state({ lastExtractedMessageId: 1, extractionCount: 1 }), currentTokens: 9_000, callLLM: ok,
    });

    expect([result.lastExtractedMessageId, result.coverageVersion]).toEqual([3, undefined]);
  });

  it('keeps the old notes and progress when publishing the new notes fails', async () => {
    writeNotes();
    const before = state({ lastExtractedMessageId: 1, extractionCount: 1, coverageVersion: SESSION_MEMORY_COVERAGE_VERSION });
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full'); });

    const result = await extractSessionMemory({
      sessionId: SESSION, scopeKey: null, messageLister: lister(rows(3)),
      config: config(), state: before, currentTokens: 9_000, callLLM: async () => ({ text: NEWER_NOTES } as ProviderResponse),
    });

    rename.mockRestore();
    const file = getSessionMemoryPath(workspace, null, SESSION);
    expect([result, fs.readFileSync(file, 'utf8'), fs.readdirSync(path.dirname(file))])
      .toEqual([{ ...before, pending: true }, VALID_NOTES, [`${SESSION}.md`]]);
  });

  it('does not let a template-only reply advance the cursor or certify coverage', async () => {
    writeNotes();
    const before = state({ lastExtractedMessageId: 1, extractionCount: 1, coverageVersion: SESSION_MEMORY_COVERAGE_VERSION });

    const result = await extractSessionMemory({
      sessionId: SESSION, scopeKey: null, messageLister: lister(rows(3)),
      config: config(), state: before, currentTokens: 9_000, callLLM: async () => ({ text: SESSION_MEMORY_TEMPLATE } as ProviderResponse),
    });

    expect([result, fs.readFileSync(getSessionMemoryPath(workspace, null, SESSION), 'utf8')]).toEqual([{ ...before, pending: true }, VALID_NOTES]);
  });
});

describe('shouldExtractSessionMemory with a pending backlog', () => {
  it('extracts without any token growth', () => {
    const result = shouldExtractSessionMemory(1_000, state({ extractionCount: 2, tokensAtLastExtraction: 1_000, pending: true }), config());

    expect(result.shouldExtract).toBe(true);
  });

  it('still respects a disabled setting', () => {
    const result = shouldExtractSessionMemory(1_000, state({ extractionCount: 2, pending: true }), config({ enabled: false }));

    expect(result.shouldExtract).toBe(false);
  });
});
