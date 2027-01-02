/**
 * Stopping replies on the web chat socket: a typed /stop reaches the running
 * reply without queueing, and a reply stopped while queued never runs.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import type { WebSocket } from '@fastify/websocket';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentCallbacks, GatewayConfig } from '@agw/types';
import { NOTHING_TO_STOP_TEXT, STOP_REQUESTED_TEXT } from '@agw/agent-core';
import { webchatPlugin, stopWebchatCleanup } from '../webchat.js';
import { hashApiKey } from '../../auth/keys.js';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import type { AgentRunner } from '../types.js';

const USER_KEY = `agw_sk_u_${crypto.randomUUID()}`;
const USER = crypto.randomUUID();
const OTHER_KEY = `agw_sk_u_${crypto.randomUUID()}`;
const OTHER = crypto.randomUUID();
const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString('base64');

let app: FastifyInstance;
let db: TestDb;
let runner: ReturnType<typeof vi.fn<AgentRunner>>;
let workspace: string;
let signals: Array<AbortSignal | undefined>;
let turnStarted: Promise<void>;
let release: () => void;

function nextMessage(ws: WebSocket, type: string, match: (m: Record<string, unknown>) => boolean = () => true): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const onMessage = (raw: Buffer) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (msg.type !== type || msg.greeting || !match(msg)) return;
      ws.off('message', onMessage);
      resolve(msg);
    };
    ws.on('message', onMessage);
  });
}

async function signIn(token = USER_KEY): Promise<WebSocket> {
  const ws = await app.injectWS('/ws');
  const authed = nextMessage(ws, 'auth.ok');
  ws.send(JSON.stringify({ type: 'auth', token }));
  await authed;
  return ws;
}

function send(ws: WebSocket, clientMsgId: string, text: string): void {
  ws.send(JSON.stringify({ type: 'chat.send', clientMsgId, sessionKey: 'main', text }));
}

beforeEach(async () => {
  db = createTestDb();
  await db.run(`INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES (?, 'test-tenant', 'u', 'user', ?, 1, 0)`, [USER, hashApiKey(USER_KEY)]);
  await db.run(`INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES (?, 'test-tenant', 'o', 'user', ?, 1, 0)`, [OTHER, hashApiKey(OTHER_KEY)]);
  signals = [];
  let markStarted!: () => void;
  turnStarted = new Promise<void>((r) => { markStarted = r; });
  const released = new Promise<void>((r) => { release = r; });
  runner = vi.fn<AgentRunner>(async (_inbound, callbacks?: AgentCallbacks) => {
    const signal = callbacks?.signal;
    signals.push(signal);
    markStarted();
    const stopped = new Promise<void>((r) => signal?.addEventListener('abort', () => r(), { once: true }));
    await Promise.race([released, stopped]);
    return (signal?.aborted ? { text: 'partial', aborted: true } : { text: 'done' }) as Awaited<ReturnType<AgentRunner>>;
  });
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-stop-'));
  const config = {
    gateway: { token: 'gw' }, agent: { workspace },
    model: { primary: 'anthropic/claude-sonnet-4-6' }, providers: {},
    session: { idleMinutes: 0, resetHour: 0 },
  } as unknown as GatewayConfig;
  app = Fastify();
  await app.register(websocket);
  await app.register(webchatPlugin, { db: db as never, config, runner, tenantId: 'test-tenant' });
  await app.ready();
});

afterEach(async () => {
  release();
  await app.close();
  stopWebchatCleanup();
  db.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('typed /stop', () => {
  it('stops the running reply from another tab of the same account', async () => {
    const first = await signIn();
    send(first, 'm1', 'long task');
    await turnStarted;
    const second = await signIn();
    const control = nextMessage(second, 'chat.control');

    send(second, 'm2', '/stop');

    expect([(await control).text, (await control).clientMsgId, signals[0]?.aborted]).toEqual([STOP_REQUESTED_TEXT, 'm2', true]);
  });

  it('finishes the stopped reply as aborted', async () => {
    const first = await signIn();
    const done = nextMessage(first, 'chat.done');
    send(first, 'm1', 'long task');
    await turnStarted;
    const second = await signIn();

    send(second, 'm2', '/stop');

    expect((await done).aborted).toBe(true);
  });

  it('says nothing is running when idle, and starts no turn', async () => {
    const ws = await signIn();
    const control = nextMessage(ws, 'chat.control');

    send(ws, 'm1', '/stop');

    expect([(await control).text, runner.mock.calls.length]).toEqual([NOTHING_TO_STOP_TEXT, 0]);
  });

  it('is never acknowledged as a run', async () => {
    const ws = await signIn();
    const acks: unknown[] = [];
    ws.on('message', (raw: Buffer) => { const m = JSON.parse(raw.toString()); if (m.type === 'chat.ack') acks.push(m); });
    const control = nextMessage(ws, 'chat.control');

    send(ws, 'm1', '/stop');
    await control;

    expect(acks).toEqual([]);
  });
});

describe('typed /stop that is not a control', () => {
  it('leaves the running reply alone when sent as an image caption', async () => {
    const first = await signIn();
    send(first, 'm1', 'long task');
    await turnStarted;
    const second = await signIn();
    const answered = new Promise<string>((resolve) => {
      second.on('message', (raw: Buffer) => {
        const m = JSON.parse(raw.toString());
        if (m.clientMsgId === 'm2' && ['chat.control', 'chat.ack', 'chat.error'].includes(m.type)) resolve(m.type);
      });
    });

    second.send(JSON.stringify({ type: 'chat.send', clientMsgId: 'm2', sessionKey: 'main', text: '/stop', images: [{ data: PNG_BASE64, mimeType: 'image/png' }] }));

    expect([(await answered) === 'chat.control', signals[0]?.aborted]).toEqual([false, false]);
  });

  it('cannot stop another account\'s reply in a chat with the same name', async () => {
    const owner = await signIn();
    send(owner, 'm1', 'long task');
    await turnStarted;
    const other = await signIn(OTHER_KEY);
    const control = nextMessage(other, 'chat.control');

    send(other, 'm2', '/stop');

    expect([(await control).text, signals[0]?.aborted]).toEqual([NOTHING_TO_STOP_TEXT, false]);
  });
});

describe('disconnect', () => {
  it('stops the running reply', async () => {
    const ws = await signIn();
    send(ws, 'm1', 'long task');
    await turnStarted;
    const stopped = new Promise<boolean>((resolve) => {
      if (signals[0]?.aborted) return resolve(true);
      signals[0]?.addEventListener('abort', () => resolve(true), { once: true });
    });

    ws.terminate();

    expect(await stopped).toBe(true);
  });
});

describe('chat.stop', () => {
  it('keeps a reply stopped while queued from ever running', async () => {
    const ws = await signIn();
    send(ws, 'm1', 'long task');
    await turnStarted;
    const queuedAck = nextMessage(ws, 'chat.ack', (m) => m.clientMsgId === 'm2');
    send(ws, 'm2', 'next');
    const { runId } = await queuedAck;
    const queuedDone = nextMessage(ws, 'chat.done', (m) => m.runId === runId);
    ws.send(JSON.stringify({ type: 'chat.stop', runId }));
    await nextMessage(ws, 'chat.stopped');

    release();
    const done = await queuedDone;

    expect([done.aborted, runner.mock.calls.length]).toEqual([true, 1]);
  });
});
