/**
 * Through the real /ws handler: a signed-in user's uploaded photo reaches the
 * agent as an image, and a gateway-token connection cannot attach files.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import type { WebSocket } from '@fastify/websocket';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { GatewayConfig, InboundMessage } from '@agw/types';
import { webchatPlugin, stopWebchatCleanup } from '../webchat.js';
import { hashApiKey } from '../../auth/keys.js';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import type { AgentRunner } from '../types.js';

const GATEWAY_TOKEN = `gw-${crypto.randomUUID()}`;
const USER_KEY = `agw_sk_user_${crypto.randomUUID()}`;
const USER_ID = crypto.randomUUID();

let app: FastifyInstance;
let db: TestDb;
let workspace: string;
let runner: ReturnType<typeof vi.fn<AgentRunner>>;

function png(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr]);
}

function nextMessage(ws: WebSocket, type: string): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const onMessage = (raw: Buffer) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (msg.type !== type) return;
      ws.off('message', onMessage);
      resolve(msg);
    };
    ws.on('message', onMessage);
  });
}

async function chat(token: string, payload: Record<string, unknown>): Promise<InboundMessage> {
  const ws = await app.injectWS('/ws');
  const authed = nextMessage(ws, 'auth.ok');
  ws.send(JSON.stringify({ type: 'auth', token }));
  await authed;
  const done = nextMessage(ws, 'chat.done');
  ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'main', text: 'what is in this photo', ...payload }));
  await done;
  ws.terminate();
  return runner.mock.calls[0]![0];
}

beforeEach(async () => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-socket-')));
  const mediaDir = path.join(workspace, 'scopes', USER_ID, 'media');
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.writeFileSync(path.join(mediaDir, '1-abc-photo.png.png'), png(64, 48));
  db = createTestDb();
  await db.run(`INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES (?, 'test-tenant', 'u', 'user', ?, 1, 0)`, [USER_ID, hashApiKey(USER_KEY)]);
  runner = vi.fn<AgentRunner>(async () => ({ text: 'ok' }) as Awaited<ReturnType<AgentRunner>>);
  const config = { gateway: { token: GATEWAY_TOKEN }, agent: { workspace }, tenantId: 'test-tenant' } as unknown as GatewayConfig;
  app = Fastify();
  await app.register(websocket);
  await app.register(webchatPlugin, { db: db as never, config, runner });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  stopWebchatCleanup();
  db.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

const ownPhoto = { path: `scopes/${USER_ID}/media/1-abc-photo.png.png`, name: 'photo.png' };

describe('web chat socket media', () => {
  it('sends a signed-in user\'s uploaded photo to the agent as an image', async () => {
    const inbound = await chat(USER_KEY, { files: [ownPhoto] });

    expect(inbound.images).toEqual([{ data: png(64, 48).toString('base64'), mimeType: 'image/png', filename: 'photo.png' }]);
  });

  it('does not attach files for a gateway-token connection', async () => {
    const inbound = await chat(GATEWAY_TOKEN, { files: [ownPhoto] });

    expect([inbound.images, inbound.text.startsWith('[1 attachment(s) not included')]).toEqual([undefined, true]);
  });

  it('still delivers a message whose attachment list is malformed', async () => {
    const inbound = await chat(USER_KEY, { files: [null, ownPhoto], images: 'nope' });

    expect(inbound.images).toHaveLength(1);
  });
});
