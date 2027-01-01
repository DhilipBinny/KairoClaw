import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAgent, type AgentContext } from '../loop.js';
import { MessageRepository } from '../../db/repositories/message.js';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { IMAGE_GEN_TOOL_NAME } from '../../constants.js';
import type { InboundMessage, GatewayConfig, Message, ProviderResponse } from '@agw/types';

const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]).toString('base64');
const SCOPE = 'user-1';
const DONE = { text: 'ok', usage: { inputTokens: 1, outputTokens: 1 } } as unknown as ProviderResponse;

let workspace: string;
let db: TestDb;

beforeEach(async () => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'media-history-')));
  db = createTestDb();
  await db.run(`INSERT INTO sessions (id, tenant_id, channel, model) VALUES ('s1', 'test-tenant', 'web', 'anthropic/claude-sonnet-4-20250514')`);
});

afterEach(() => {
  db.close?.();
  fs.rmSync(workspace, { recursive: true, force: true });
});

async function turn(inbound: Partial<InboundMessage>, overrides: Partial<AgentContext> = {}): Promise<void> {
  const config = {
    model: { primary: 'anthropic/claude-sonnet-4-20250514', fallback: '', fallbackChain: [] },
    agent: {
      name: 'Test', workspace, maxToolRounds: 5,
      compactionThreshold: 0.75, softCompactionThreshold: 0.5, keepRecentMessages: 10,
      routing: { enabled: false }, sessionMemory: { enabled: false },
    },
    gateway: { port: 3000, host: '0.0.0.0', token: '' },
    providers: {},
  } as unknown as GatewayConfig;
  const session = (await db.get<AgentContext['session']>('SELECT * FROM sessions WHERE id = ?', ['s1']))!;
  await runAgent({ text: '', channel: 'web', chatId: 'web:s1', chatType: 'private', ...inbound } as InboundMessage, {}, {
    db: db as never, config, session, tenantId: 'test-tenant', scopeKey: SCOPE,
    model: 'anthropic/claude-sonnet-4-20250514', ephemeral: false, tools: [],
    callLLM: async () => DONE,
    ...overrides,
  } as AgentContext);
}

function textOf(messages: Message[]): string {
  return JSON.stringify(messages);
}

describe('images across turns', () => {
  it('reminds the model of an earlier upload and where it is saved', async () => {
    await turn({ text: 'here is my photo', images: [{ data: PNG_BASE64, mimeType: 'image/png' }] });
    const callLLM = vi.fn(async (_args: { messages: Message[] }) => DONE);

    await turn({ text: 'what was in it?' }, { callLLM });

    expect(textOf(callLLM.mock.calls[0]![0].messages)).toMatch(/here is my photo\\n\\n\[Attached images saved at: scopes\/user-1\/media\/\d+-[a-f0-9]+\.png\]/);
  });

  it('keeps the saved-path note out of the stored message and records the reference', async () => {
    await turn({ text: 'here is my photo', images: [{ data: PNG_BASE64, mimeType: 'image/png' }] });

    const [row] = await new MessageRepository(db as never).listBySession('s1');
    expect([row!.content, JSON.parse(row!.metadata!).mediaRefs[0].origin]).toEqual(['here is my photo', 'upload']);
  });

  it('records an image_generate result on the reply and reminds the model of it next turn', async () => {
    const mediaDir = path.join(workspace, 'scopes', SCOPE, 'media');
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.writeFileSync(path.join(mediaDir, 'gen-1.png'), 'x');
    let round = 0;
    await turn({ text: 'draw a cat' }, {
      callLLM: async () => (++round === 1
        ? { text: '', usage: { inputTokens: 1, outputTokens: 1 }, toolCalls: [{ id: 't1', type: 'function', function: { name: IMAGE_GEN_TOOL_NAME, arguments: '{"prompt":"cat"}' } }] }
        : { text: 'here you go', usage: { inputTokens: 1, outputTokens: 1 } }) as unknown as ProviderResponse,
      executeTool: async () => ({
        success: true, path: 'scopes/user-1/media/gen-1.png',
        _media: [{ type: 'image', filePath: path.join(mediaDir, 'gen-1.png'), fileName: 'gen-1.png', mimeType: 'image/png' }],
      }),
    });
    const callLLM = vi.fn(async (_args: { messages: Message[] }) => DONE);

    await turn({ text: 'make it blue' }, { callLLM });

    expect(textOf(callLLM.mock.calls[0]![0].messages)).toContain('here you go\\n\\n[Images sent with this reply, saved at: scopes/user-1/media/gen-1.png]');
  });

  it('keeps exactly one note per image after overflow recovery reloads history', async () => {
    await turn({ text: 'here is my photo', images: [{ data: PNG_BASE64, mimeType: 'image/png' }] });
    const repo = new MessageRepository(db as never);
    const [photoRow] = await repo.listBySession('s1');
    for (let i = 0; i < 16; i++) {
      await db.run(
        `INSERT INTO messages (session_id, tenant_id, role, content, created_at) VALUES ('s1','test-tenant',?,?,?)`,
        [i % 2 === 0 ? 'assistant' : 'user', `FILLER_${i}`, new Date(Date.now() - 60_000 + i).toISOString()],
      );
    }
    await db.run('UPDATE messages SET created_at = ? WHERE id = ?', [new Date().toISOString(), photoRow!.id]);
    const realCalls: Message[][] = [];

    await turn({ text: 'describe it' }, {
      callLLM: async (args: { messages: Message[]; systemPrompt?: unknown }) => {
        const first = typeof args.messages[0]?.content === 'string' ? args.messages[0].content : '';
        const sys = typeof args.systemPrompt === 'string' ? args.systemPrompt : '';
        if (sys.includes('summarizer') || first.includes('STRUCTURED summary')) {
          return { text: '## Active Tasks\n- none\n## Resolved Topics\n- t\n## Key Facts\n- f\n## Current Work\n- w', usage: { inputTokens: 1, outputTokens: 1 } } as unknown as ProviderResponse;
        }
        realCalls.push(args.messages);
        if (realCalls.length === 1) throw new Error('prompt is too long');
        return DONE;
      },
    } as Partial<AgentContext>);

    const afterReload = textOf(realCalls.at(-1)!);
    expect([afterReload.includes('[Context Summary'), afterReload.split('[Attached images saved at:').length - 1]).toEqual([true, 1]);
    expect((await repo.listBySession('s1')).some(r => r.content.includes('saved at'))).toBe(false);
  });
});
