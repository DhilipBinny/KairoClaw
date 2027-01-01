/**
 * A photo uploaded in the web chat reaches the model as an image, is saved
 * with a scope-checked reference, and is shown again on the next message.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAgent, type AgentContext } from '../loop.js';
import { MessageRepository } from '../../db/repositories/message.js';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { prepareWebchatMedia } from '../../channels/webchat-uploads.js';
import type { InboundMessage, GatewayConfig, Message, MessageContentPart, ProviderResponse } from '@agw/types';

const USER = '11111111-1111-4111-8111-111111111111';
const DONE = { text: 'ok', usage: { inputTokens: 1, outputTokens: 1 } } as unknown as ProviderResponse;

function png(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr]);
}

let workspace: string;
let db: TestDb;

beforeEach(async () => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-turn-')));
  db = createTestDb();
  await db.run(`INSERT INTO sessions (id, tenant_id, channel, model) VALUES ('s1', 'test-tenant', 'web', 'anthropic/claude-sonnet-4-20250514')`);
});

afterEach(() => {
  db.close?.();
  fs.rmSync(workspace, { recursive: true, force: true });
});

async function turn(inbound: Partial<InboundMessage>, callLLM: AgentContext['callLLM']): Promise<void> {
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
  await runAgent({ text: '', channel: 'web', chatId: `web:${USER}:main`, chatType: 'private', userId: USER, ...inbound } as InboundMessage, {}, {
    db: db as never, config, session, tenantId: 'test-tenant', scopeKey: USER,
    model: 'anthropic/claude-sonnet-4-20250514', ephemeral: false, tools: [], callLLM,
  } as AgentContext);
}

const imageParts = (callLLM: ReturnType<typeof vi.fn>, call: number) => {
  const last = (callLLM.mock.calls[call]![0] as { messages: Message[] }).messages.at(-1)!;
  return Array.isArray(last.content) ? (last.content as MessageContentPart[]).filter(p => p.type === 'image') : [];
};

async function uploadedPhotoMessage(): Promise<Partial<InboundMessage>> {
  const dir = path.join(workspace, 'scopes', USER, 'media');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '1-abc-photo.png.png'), png(640, 480));
  const attached = await prepareWebchatMedia(workspace, USER, [], [{ path: `scopes/${USER}/media/1-abc-photo.png.png`, name: 'photo.png' }]);
  return { text: 'here is my photo', images: attached.images };
}

describe('a web chat photo upload', () => {
  it('reaches the model as an image on the turn it is sent', async () => {
    const callLLM = vi.fn(async () => DONE);

    await turn(await uploadedPhotoMessage(), callLLM);

    expect(imageParts(callLLM, 0)).toHaveLength(1);
  });

  it('is saved with a media reference in the user\'s scope', async () => {
    await turn(await uploadedPhotoMessage(), async () => DONE);

    const [row] = await new MessageRepository(db as never).listBySession('s1');
    expect(JSON.parse(row!.metadata!).mediaRefs).toEqual([expect.objectContaining({ origin: 'upload', scope: USER, mimeType: 'image/png' })]);
  });

  it('is shown to the model again on the next message', async () => {
    const callLLM = vi.fn(async () => DONE);
    await turn(await uploadedPhotoMessage(), callLLM);

    await turn({ text: 'what colour is the shirt' }, callLLM);

    expect(imageParts(callLLM, 1)).toHaveLength(1);
  });
});
