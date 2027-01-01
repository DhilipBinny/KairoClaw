import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { GatewayConfig, ProviderResponse } from '@agw/types';
import { rowToMessage } from '@agw/agent-core';
import { AnthropicProvider } from '@agw/provider-bridge';
import { compactSession } from '../compaction.js';
import { MessageRepository } from '../../db/repositories/message.js';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';

const anthropic = vi.hoisted(() => ({ params: null as Record<string, unknown> | null }));
vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    messages = {
      stream: (params: Record<string, unknown>) => {
        anthropic.params = params;
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'message_start', message: { usage: { input_tokens: 1 } } };
            yield { type: 'content_block_start', content_block: { type: 'text', text: '' } };
            yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } };
            yield { type: 'message_delta', usage: { output_tokens: 1 } };
          },
        };
      },
    };
  },
}));

const MODEL = 'anthropic/claude-sonnet-4-20250514';
const SESSION = 's1';
const TENANT = 'test-tenant';
const KEEP = 4;
const THINKING = JSON.stringify([{ thinking: 'I should read the file', signature: 'sig-abc' }]);
const TOOL_CALLS = JSON.stringify([{ id: 'call_1', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }]);
const GEMINI_TOOL_CALLS = JSON.stringify([{ id: 'call_g', function: { name: 'read_file', arguments: '{}' }, thoughtSignature: 'gemini-sig' }]);
const SUMMARY: ProviderResponse = { text: '## Summary\n- earlier work', usage: { inputTokens: 1, outputTokens: 1 } } as unknown as ProviderResponse;

const config = {
  model: { primary: MODEL, fallback: '', fallbackChain: [] },
  agent: { keepRecentMessages: KEEP },
  providers: {},
} as unknown as GatewayConfig;

let db: TestDb;
let repo: MessageRepository;

beforeEach(async () => {
  anthropic.params = null;
  db = createTestDb();
  repo = new MessageRepository(db as never);
  await db.run(`INSERT INTO sessions (id, tenant_id, channel, model) VALUES (?, ?, 'telegram', ?)`, [SESSION, TENANT, MODEL]);
});

afterEach(() => {
  db.close();
});

async function addFiller(count: number): Promise<void> {
  const roles = Array.from({ length: count }, (_, i) => (i % 2 === 0 ? 'user' : 'assistant'));
  for (const [i, role] of roles.entries()) {
    await repo.create({ sessionId: SESSION, tenantId: TENANT, role, content: `older message ${i}` });
  }
}

/** Seeds older filler then a recent tool turn whose assistant row carries the given fields. */
async function seedToolTurn(assistant: { toolCalls: string; thinkingBlocks?: string }): Promise<void> {
  await addFiller(8);
  await repo.create({ sessionId: SESSION, tenantId: TENANT, role: 'user', content: 'read a.txt' });
  await repo.create({ sessionId: SESSION, tenantId: TENANT, role: 'assistant', content: '', ...assistant });
  await repo.create({ sessionId: SESSION, tenantId: TENANT, role: 'tool', content: 'file contents', toolCallId: JSON.parse(assistant.toolCalls)[0].id });
  await repo.create({ sessionId: SESSION, tenantId: TENANT, role: 'assistant', content: 'done' });
}

async function compact(): Promise<void> {
  const result = await compactSession(SESSION, TENANT, MODEL, db as never, config, async () => SUMMARY);
  expect(result.compacted).toBe(true);
}

async function retainedToolCallRow() {
  const rows = await repo.listBySession(SESSION);
  return rows.find(r => r.role === 'assistant' && r.tool_calls)!;
}

async function sendReloadedHistory(): Promise<Array<{ role: string; content: unknown }>> {
  const rows = await repo.listBySession(SESSION);
  const provider = new AnthropicProvider({ apiKey: 'test-key', defaultModel: 'claude-sonnet-4-20250514' }, config);
  await provider.chat({ model: 'claude-sonnet-4-20250514', messages: rows.map(rowToMessage), systemPrompt: 'sys' });
  return anthropic.params!.messages as Array<{ role: string; content: unknown }>;
}

describe('compaction keeps thinking blocks on retained messages', () => {
  it('stores the signed thinking blocks on the re-inserted assistant row', async () => {
    await seedToolTurn({ toolCalls: TOOL_CALLS, thinkingBlocks: THINKING });

    await compact();

    expect((await retainedToolCallRow()).thinking_blocks).toBe(THINKING);
  });

  it('sends signed thinking before tool_use in the reloaded Anthropic request', async () => {
    await seedToolTurn({ toolCalls: TOOL_CALLS, thinkingBlocks: THINKING });
    await compact();

    const messages = await sendReloadedHistory();

    const toolTurn = messages.find(m => Array.isArray(m.content) && (m.content as Array<{ type: string }>).some(b => b.type === 'tool_use'))!;
    expect(toolTurn.content).toEqual([
      { type: 'thinking', thinking: 'I should read the file', signature: 'sig-abc' },
      { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a.txt' } },
    ]);
  });

  it('keeps a retained assistant without thinking valid', async () => {
    await seedToolTurn({ toolCalls: TOOL_CALLS });
    await compact();

    const messages = await sendReloadedHistory();

    const toolTurn = messages.find(m => Array.isArray(m.content) && (m.content as Array<{ type: string }>).some(b => b.type === 'tool_use'))!;
    expect([(await retainedToolCallRow()).thinking_blocks, toolTurn.content]).toEqual([
      null,
      [{ type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a.txt' } }],
    ]);
  });

  it('keeps the Gemini thoughtSignature stored inside tool_calls', async () => {
    await seedToolTurn({ toolCalls: GEMINI_TOOL_CALLS });

    await compact();

    expect(JSON.parse((await retainedToolCallRow()).tool_calls!)[0].thoughtSignature).toBe('gemini-sig');
  });
});
