import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAgent, type AgentContext } from '../loop.js';
import { MessageRepository } from '../../db/repositories/message.js';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import type { InboundMessage, GatewayConfig, Message, MessageContentPart, ProviderResponse } from '@agw/types';

const compaction = vi.hoisted(() => ({ fail: false }));
vi.mock('../compaction.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../compaction.js')>();
  return {
    ...actual,
    compactSession: async (...args: Parameters<typeof actual.compactSession>) => {
      if (compaction.fail) throw new Error('compaction failed');
      return actual.compactSession(...args);
    },
  };
});

const SCOPE = 'user-1';
const DONE = { text: 'ok', usage: { inputTokens: 1, outputTokens: 1 } } as unknown as ProviderResponse;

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

beforeEach(async () => {
  compaction.fail = false;
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'replay-turn-')));
  db = createTestDb();
  await db.run(`INSERT INTO sessions (id, tenant_id, channel, model) VALUES ('s1', 'test-tenant', 'telegram', 'anthropic/claude-sonnet-4-20250514')`);
});

afterEach(() => {
  db.close?.();
  fs.rmSync(workspace, { recursive: true, force: true });
});

async function turn(inbound: Partial<InboundMessage>, callLLM: AgentContext['callLLM'] = async () => DONE, ephemeral = false): Promise<void> {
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
  await runAgent({ text: '', channel: 'telegram', chatId: 'telegram:1', chatType: 'private', ...inbound } as InboundMessage, {}, {
    db: db as never, config, session, tenantId: 'test-tenant', scopeKey: SCOPE,
    model: 'anthropic/claude-sonnet-4-20250514', ephemeral, tools: [], callLLM,
  } as AgentContext);
}

function lastUser(callLLM: ReturnType<typeof vi.fn>): Message {
  return (callLLM.mock.calls[0]![0] as { messages: Message[] }).messages.at(-1)!;
}

function imagesIn(message: Message): string[] {
  return Array.isArray(message.content)
    ? (message.content as MessageContentPart[]).filter(p => p.type === 'image').map(p => (p as { source: { data: string } }).source.data)
    : [];
}

describe('showing the previous turn\'s images again', () => {
  it('attaches the photo from the previous turn to the follow-up', async () => {
    await turn({ text: 'here is my photo', images: [{ data: PHOTO, mimeType: 'image/png' }] });
    const callLLM = vi.fn(async () => DONE);

    await turn({ text: 'what does the sign say?' }, callLLM);

    const msg = lastUser(callLLM);
    const text = (msg.content as MessageContentPart[]).find(p => p.type === 'text') as { text: string };
    expect([imagesIn(msg), text.text.endsWith('[The images from the previous turn are attached again so you can see them.]')]).toEqual([[PHOTO], true]);
  });

  it('stores the follow-up without the note or any image', async () => {
    await turn({ text: 'here is my photo', images: [{ data: PHOTO, mimeType: 'image/png' }] });

    await turn({ text: 'what does the sign say?' });

    const rows = await new MessageRepository(db as never).listBySession('s1');
    const followUp = rows.filter(r => r.role === 'user').at(-1)!;
    expect([followUp.content, JSON.parse(followUp.metadata!).mediaRefs]).toEqual(['what does the sign say?', undefined]);
  });

  it('does not attach it again two turns later', async () => {
    await turn({ text: 'here is my photo', images: [{ data: PHOTO, mimeType: 'image/png' }] });
    await turn({ text: 'thanks' });
    const callLLM = vi.fn(async () => DONE);

    await turn({ text: 'what else?' }, callLLM);

    expect(imagesIn(lastUser(callLLM))).toEqual([]);
  });

  it('does not attach it to an ephemeral run', async () => {
    await turn({ text: 'here is my photo', images: [{ data: PHOTO, mimeType: 'image/png' }] });
    const callLLM = vi.fn(async () => DONE);

    await turn({ text: 'scheduled check' }, callLLM, true);

    expect(imagesIn(lastUser(callLLM))).toEqual([]);
  });

  it.each([
    ['compaction succeeds', false],
    ['compaction fails', true],
  ])('drops the replay note with the images during overflow recovery when %s', async (_case, compactionFails) => {
    await turn({ text: 'here is my photo', images: [{ data: PHOTO, mimeType: 'image/png' }] });
    for (let i = 0; i < 16; i++) {
      await db.run(
        `INSERT INTO messages (session_id, tenant_id, role, content, created_at) VALUES ('s1','test-tenant',?,?,?)`,
        [i % 2 === 0 ? 'assistant' : 'user', `FILLER_${i}`, new Date(Date.now() - 120_000 + i).toISOString()],
      );
    }
    await db.run("UPDATE messages SET created_at = ? WHERE content = 'here is my photo'", [new Date(Date.now() - 1_000).toISOString()]);
    const realCalls: Message[][] = [];
    const callLLM = async (args: { messages: Message[]; systemPrompt?: unknown }) => {
      const first = typeof args.messages[0]?.content === 'string' ? args.messages[0].content : '';
      const sys = typeof args.systemPrompt === 'string' ? args.systemPrompt : '';
      if (sys.includes('summarizer') || first.includes('STRUCTURED summary')) {
        return { text: '## Active Tasks\n- none\n## Resolved Topics\n- t\n## Key Facts\n- f\n## Current Work\n- w', usage: { inputTokens: 1, outputTokens: 1 } } as unknown as ProviderResponse;
      }
      realCalls.push(structuredClone(args.messages));
      if (realCalls.length === 1) throw new Error('prompt is too long');
      return DONE;
    };

    compaction.fail = compactionFails;

    await turn({ text: 'what does the sign say?' }, callLLM as AgentContext['callLLM']);

    const [firstTry, retry] = [JSON.stringify(realCalls[0]), JSON.stringify(realCalls.at(-1))];
    expect([firstTry.includes('attached again'), retry.includes('attached again'), retry.includes(PHOTO)]).toEqual([true, false, false]);
  });
});
