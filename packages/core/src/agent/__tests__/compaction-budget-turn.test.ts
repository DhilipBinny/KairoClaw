import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAgent, type AgentContext } from '../loop.js';
import { estimateTurnOverhead, turnImageCount } from '../request-budget.js';
import { IMAGE_TOKEN_ESTIMATE } from '../../constants.js';
import { MessageRepository } from '../../db/repositories/message.js';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { MODEL_DEFAULTS } from '@agw/provider-bridge';
import { getSessionMemoryPath } from '@agw/memory-engine';
import type { GatewayConfig, InboundMessage, Message, ProviderResponse, StructuredSystemPrompt, ToolDefinition } from '@agw/types';

const SCOPE = 'user-1';
const MODEL = 'anthropic/claude-sonnet-4-20250514';
const DONE = { text: 'ok', usage: { inputTokens: 1, outputTokens: 1 } } as unknown as ProviderResponse;
const SUMMARY = { text: '## Active Tasks\n- none\n## Resolved Topics\n- t\n## Key Facts\n- f\n## Current Work\n- w', usage: { inputTokens: 1, outputTokens: 1 } } as unknown as ProviderResponse;
const words = (chars: number) => 'lorem '.repeat(Math.ceil(chars / 6)).slice(0, chars);
const BIG_TOOL: ToolDefinition = { name: 'big_tool', description: words(72_000), parameters: { type: 'object', properties: {} } };
const HUGE_TOOL: ToolDefinition = { name: 'huge_tool', description: words(120_000), parameters: { type: 'object', properties: {} } };
const NOTES = '## Current State\n- NOTE_MARKER working on the report\n## Task / Request\n- read the report\n';
const CAPS = { ...MODEL_DEFAULTS, provider: 'anthropic', contextWindow: 50_000, maxOutputTokens: 1_000 };

function png(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr]);
}
const PHOTO = png(640, 480).toString('base64');

let workspace: string;
let db: TestDb;
let repo: MessageRepository;

beforeEach(async () => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'budget-turn-')));
  db = createTestDb();
  repo = new MessageRepository(db as never);
  await db.run(`INSERT INTO sessions (id, tenant_id, channel, model) VALUES ('s1', 'test-tenant', 'telegram', ?)`, [MODEL]);
});

afterEach(() => {
  db.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function isSummaryCall(args: { purpose?: string }): boolean {
  return args.purpose === 'compaction';
}

async function turn(inbound: Partial<InboundMessage>, callLLM: AgentContext['callLLM'], tools: ToolDefinition[] = []) {
  const config = {
    model: { primary: MODEL, fallback: '', fallbackChain: [] },
    agent: {
      name: 'Test', workspace, maxToolRounds: 5,
      compactionThreshold: 0.75, softCompactionThreshold: 0.5, keepRecentMessages: 10,
      routing: { enabled: false }, sessionMemory: { enabled: false },
    },
    models: { capabilities: { 'claude-sonnet-4-20250514': { contextWindow: CAPS.contextWindow, maxOutputTokens: CAPS.maxOutputTokens } } },
    gateway: { port: 3000, host: '0.0.0.0', token: '' },
    providers: {},
  } as unknown as GatewayConfig;
  const session = (await db.get<AgentContext['session']>('SELECT * FROM sessions WHERE id = ?', ['s1']))!;
  return runAgent({ text: '', channel: 'telegram', chatId: 'telegram:1', chatType: 'private', ...inbound } as InboundMessage, {}, {
    db: db as never, config, session, tenantId: 'test-tenant', scopeKey: SCOPE,
    model: MODEL, ephemeral: false, tools, callLLM,
  } as AgentContext);
}

/** A short history whose earlier completed turn is large (~8k tokens). */
async function seedSmallHistory(): Promise<void> {
  await repo.create({ sessionId: 's1', tenantId: 'test-tenant', role: 'user', content: 'read the report' });
  await repo.create({ sessionId: 's1', tenantId: 'test-tenant', role: 'assistant', content: words(30_000) });
  await repo.create({ sessionId: 's1', tenantId: 'test-tenant', role: 'user', content: 'thanks' });
  await repo.create({ sessionId: 's1', tenantId: 'test-tenant', role: 'assistant', content: 'you are welcome' });
}

const base = { systemPrompt: { cached: '', dynamic: '' }, tools: [], inbound: { text: '' } as InboundMessage, imageCount: 0, caps: CAPS };

describe('pre-turn compaction budget', () => {
  it('compacts a small history when the tool schemas fill most of the window', async () => {
    await seedSmallHistory();
    const callLLM = vi.fn(async (args: { purpose?: string }) => (isSummaryCall(args) ? SUMMARY : DONE));

    await turn({ text: 'next step?' }, callLLM as never, [BIG_TOOL]);

    const rows = await repo.listBySession('s1');
    expect([callLLM.mock.calls.some(([a]) => isSummaryCall(a)), rows[0]!.content.startsWith('[Context Summary')]).toEqual([true, true]);
  });

  it('compacts a small history when the incoming message is large', async () => {
    await seedSmallHistory();
    const callLLM = vi.fn(async (args: { purpose?: string }) => (isSummaryCall(args) ? SUMMARY : DONE));

    await turn({ text: words(150_000) }, callLLM as never);

    expect(callLLM.mock.calls.some(([a]) => isSummaryCall(a))).toBe(true);
  });

  it('leaves the same small history alone when the request is small', async () => {
    await seedSmallHistory();
    const callLLM = vi.fn(async (args: { purpose?: string }) => (isSummaryCall(args) ? SUMMARY : DONE));

    await turn({ text: 'next step?' }, callLLM as never);

    expect(callLLM.mock.calls.some(([a]) => isSummaryCall(a))).toBe(false);
  });
});

describe('turn overhead estimate', () => {
  it('counts the incoming text and the quoted reply', () => {
    const inbound = { text: words(3_800), replyContext: { senderName: 'Sam', fromAssistant: false, text: words(3_800) } } as InboundMessage;

    const added = estimateTurnOverhead({ ...base, inbound }) - estimateTurnOverhead(base);

    expect(added).toBeGreaterThanOrEqual(2_000);
  });

  it('counts each attached image', () => {
    const added = estimateTurnOverhead({ ...base, imageCount: 2 }) - estimateTurnOverhead(base);

    expect(added).toBe(2 * IMAGE_TOKEN_ESTIMATE);
  });

  it('reserves the reply allowance', () => {
    const overhead = estimateTurnOverhead(base);

    expect(overhead).toBe(CAPS.maxOutputTokens);
  });

  it('counts the user\'s and the quoted message\'s images', () => {
    const inbound = { text: 'x', images: [{ data: PHOTO, mimeType: 'image/png' }], replyContext: { senderName: 'Sam', fromAssistant: false, images: [{ data: PHOTO, mimeType: 'image/png' }] } } as InboundMessage;

    const count = turnImageCount(inbound, [], { workspace, scopeKey: SCOPE }, true);

    expect(count).toBe(2);
  });

  it('counts no images for a model without vision', () => {
    const inbound = { text: 'x', images: [{ data: PHOTO, mimeType: 'image/png' }] } as InboundMessage;

    const count = turnImageCount(inbound, [], { workspace, scopeKey: SCOPE }, false);

    expect(count).toBe(0);
  });

  it('counts the previous turn\'s images that will be shown again', async () => {
    await turn({ text: 'here is my photo', images: [{ data: PHOTO, mimeType: 'image/png' }] }, async () => DONE);
    const rows = await repo.listBySession('s1');

    const count = turnImageCount({ text: 'what does it say?' } as InboundMessage, rows, { workspace, scopeKey: SCOPE }, true);

    expect(count).toBe(1);
  });
});

describe('reactive compaction that changes nothing', () => {
  it('still rolls back the failed turn\'s user message', async () => {
    const callLLM = async (args: { purpose?: string; messages: Message[] }) => {
      if (isSummaryCall(args)) return SUMMARY;
      throw new Error('prompt is too long');
    };

    const result = await turn({ text: 'hello' }, callLLM as never);

    expect([result.error, (await repo.listBySession('s1')).length]).toEqual([true, 0]);
  });
});

describe('reactive recovery after the provider rejects the request', () => {
  it('does not rewrite history when the tools and prompt alone exceed the window', async () => {
    await seedSmallHistory();
    const before = await repo.listBySession('s1');
    const callLLM = vi.fn(async (args: { purpose?: string }) => {
      if (isSummaryCall(args)) return SUMMARY;
      throw new Error('prompt is too long');
    });

    await turn({ text: 'next step?' }, callLLM as never, [HUGE_TOOL]);

    const after = await repo.listBySession('s1');
    expect([callLLM.mock.calls.some(([a]) => isSummaryCall(a)), after.map(r => r.id)]).toEqual([false, before.map(r => r.id)]);
  });

  it('drops the injected session notes from the prompt once a summary replaces them', async () => {
    const notesPath = getSessionMemoryPath(workspace, SCOPE, 's1');
    fs.mkdirSync(path.dirname(notesPath), { recursive: true });
    fs.writeFileSync(notesPath, NOTES);
    await seedSmallHistory();
    const prompts: StructuredSystemPrompt[] = [];
    const callLLM = async (args: { purpose?: string; systemPrompt: StructuredSystemPrompt }) => {
      if (isSummaryCall(args)) return SUMMARY;
      prompts.push(args.systemPrompt);
      if (prompts.length === 1) throw new Error('prompt is too long');
      return DONE;
    };

    await turn({ text: 'next step?' }, callLLM as never);

    expect(prompts.map(p => p.dynamic.includes('NOTE_MARKER'))).toEqual([true, false]);
  });
});
