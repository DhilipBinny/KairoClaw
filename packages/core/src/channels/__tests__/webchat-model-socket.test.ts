/**
 * Model picker frames on the web chat socket: bound to the confirmed
 * selection, ordered with messages on the same chat.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import type { WebSocket } from '@fastify/websocket';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GatewayConfig } from '@agw/types';
import { webchatPlugin, stopWebchatCleanup } from '../webchat.js';
import { WEBCHAT_MODEL_CHANGED_MESSAGE } from '../../constants.js';
import { webChatId } from '../webchat-session.js';
import { hashApiKey } from '../../auth/keys.js';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { SessionRepository } from '../../db/repositories/session.js';
import type { AgentRunner } from '../types.js';

const USER_KEY = `agw_sk_u_${crypto.randomUUID()}`;
const USER = crypto.randomUUID();
const PRIMARY = 'anthropic/claude-sonnet-4-6';
const CHEAP = 'openai/gpt-5-mini';

let app: FastifyInstance;
let db: TestDb;
let sessions: SessionRepository;
let runner: ReturnType<typeof vi.fn<AgentRunner>>;
let config: GatewayConfig;
let workspace: string;
let sessionId: string;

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

async function signIn(token: string): Promise<WebSocket> {
  const ws = await app.injectWS('/ws');
  const authed = nextMessage(ws, 'auth.ok');
  ws.send(JSON.stringify({ type: 'auth', token }));
  await authed;
  return ws;
}

async function select(ws: WebSocket, selectionId: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const reply = new Promise<Record<string, unknown>>((resolve) => {
    const onMessage = (raw: Buffer) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      if ((msg.type === 'chat.selected' || msg.type === 'chat.select.error') && msg.selectionId === selectionId) {
        ws.off('message', onMessage);
        resolve(msg);
      }
    };
    ws.on('message', onMessage);
  });
  ws.send(JSON.stringify({ type: 'chat.select', selectionId, ...payload }));
  return reply;
}

function setModel(ws: WebSocket, selectionId: string, model: string): Promise<Record<string, unknown>> {
  const reply = nextMessage(ws, 'chat.model.result', (m) => m.modelReqId === 'w1');
  ws.send(JSON.stringify({ type: 'chat.model.set', modelReqId: 'w1', selectionId, sessionKey: 'main', sessionId, model }));
  return reply;
}

async function storedChoice(): Promise<unknown> {
  const row = await sessions.getById(sessionId);
  return JSON.parse(row?.metadata || '{}').model_override;
}

beforeEach(async () => {
  db = createTestDb();
  sessions = new SessionRepository(db as never);
  await db.run(`INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES (?, 'test-tenant', 'u', 'user', ?, 1, 0)`, [USER, hashApiKey(USER_KEY)]);
  sessionId = crypto.randomUUID();
  await sessions.create({ id: sessionId, tenantId: 'test-tenant', userId: USER, channel: 'web', chatId: webChatId(USER, 'main'), metadata: { model_override: PRIMARY } });
  runner = vi.fn<AgentRunner>(async () => ({ text: 'ok' }) as Awaited<ReturnType<AgentRunner>>);
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-model-'));
  config = {
    gateway: { token: 'gw' }, agent: { workspace, modelChoice: 'all' },
    model: { primary: PRIMARY, fallbackChain: [CHEAP] }, providers: {},
    session: { idleMinutes: 0, resetHour: 0 },
  } as unknown as GatewayConfig;
  app = Fastify();
  await app.register(websocket);
  await app.register(webchatPlugin, { db: db as never, config, runner, tenantId: 'test-tenant', isProviderAvailable: () => true });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  stopWebchatCleanup();
  db.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('model picker frames', () => {
  it('change the confirmed chat\'s model', async () => {
    const ws = await signIn(USER_KEY);
    await select(ws, 'sel-a', { sessionKey: 'main' });

    const result = await setModel(ws, 'sel-a', CHEAP);

    expect([result.refused, await storedChoice()]).toEqual([undefined, CHEAP]);
  });

  it('are refused after a later switch failed, leaving the earlier chat unchanged', async () => {
    const ws = await signIn(USER_KEY);
    await select(ws, 'sel-a', { sessionKey: 'main' });
    await select(ws, 'sel-b', { sessionKey: 'other', sessionId: crypto.randomUUID() });

    const result = await setModel(ws, 'sel-a', CHEAP);

    expect([result.refused, await storedChoice()]).toEqual([true, PRIMARY]);
  });

  it('are refused when they name an earlier selection', async () => {
    const ws = await signIn(USER_KEY);
    await select(ws, 'sel-a', { sessionKey: 'main' });
    await select(ws, 'sel-b', { sessionKey: 'main' });

    const result = await setModel(ws, 'sel-a', CHEAP);

    expect([result.refused, await storedChoice()]).toEqual([true, PRIMARY]);
  });

  it('wait for a reply already running on the chat', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let storedDuringRun: unknown = 'unread';
    runner.mockImplementationOnce(async () => {
      await held;
      storedDuringRun = await storedChoice();
      return { text: 'ok' } as Awaited<ReturnType<AgentRunner>>;
    });
    const ws = await signIn(USER_KEY);
    await select(ws, 'sel-a', { sessionKey: 'main' });
    const acked = nextMessage(ws, 'chat.ack');
    ws.send(JSON.stringify({ type: 'chat.send', clientMsgId: 'm1', sessionKey: 'main', text: 'hello', model: PRIMARY }));
    await acked;
    const change = setModel(ws, 'sel-a', CHEAP);
    release();

    await change;

    expect(storedDuringRun).toBe(PRIMARY);
  });

  it('pass the shown model to the runner with a message', async () => {
    const ws = await signIn(USER_KEY);
    await select(ws, 'sel-a', { sessionKey: 'main' });
    const done = nextMessage(ws, 'chat.done');

    await setModel(ws, 'sel-a', CHEAP);
    ws.send(JSON.stringify({ type: 'chat.send', clientMsgId: 'm1', sessionKey: 'main', text: 'hello', model: CHEAP, modelSessionId: sessionId }));
    await done;

    expect(runner.mock.calls[0]![0].expectedModel).toEqual({ model: CHEAP, sessionId });
  });

  it('ignore a shown model from the shared gateway token', async () => {
    const ws = await signIn('gw');
    await select(ws, 'sel-a', { sessionKey: 'main' });
    const done = nextMessage(ws, 'chat.done');

    ws.send(JSON.stringify({ type: 'chat.send', clientMsgId: 'm1', sessionKey: 'main', text: 'hello', model: CHEAP }));
    await done;

    expect(runner.mock.calls[0]![0].expectedModel).toBeUndefined();
  });

  it('refuse a message whose shown model is stale before acknowledging it', async () => {
    const ws = await signIn(USER_KEY);
    await select(ws, 'sel-a', { sessionKey: 'main' });
    const refused = nextMessage(ws, 'chat.error', (m) => m.clientMsgId === 'm1');

    ws.send(JSON.stringify({ type: 'chat.send', clientMsgId: 'm1', sessionKey: 'main', text: 'hello', model: CHEAP, modelSessionId: sessionId }));
    const msg = await refused;

    expect([msg.runId, runner.mock.calls.length]).toEqual([undefined, 0]);
  });

  it('refuse, and give back, a message whose chosen model the setting no longer allows', async () => {
    const ws = await signIn(USER_KEY);
    await select(ws, 'sel-a', { sessionKey: 'main' });
    await setModel(ws, 'sel-a', CHEAP);
    const refused = nextMessage(ws, 'chat.error', (m) => m.clientMsgId === 'm1');

    (config.agent as { modelChoice: string }).modelChoice = 'admin_only';
    ws.send(JSON.stringify({ type: 'chat.send', clientMsgId: 'm1', sessionKey: 'main', text: 'hello', model: CHEAP, modelSessionId: sessionId }));
    const msg = await refused;

    // Refused before acknowledgement (no run id), so the browser keeps the draft; nothing ran.
    expect([msg.runId, msg.message, runner.mock.calls.length]).toEqual([undefined, WEBCHAT_MODEL_CHANGED_MESSAGE, 0]);
  });

  it('show an account the setting no longer lets choose no picker and no models', async () => {
    const ws = await signIn(USER_KEY);
    await select(ws, 'sel-a', { sessionKey: 'main' });
    const result = nextMessage(ws, 'chat.model.result');

    (config.agent as { modelChoice: string }).modelChoice = 'admin_only';
    ws.send(JSON.stringify({ type: 'chat.model', modelReqId: 'r1', selectionId: 'sel-a', sessionKey: 'main' }));
    const msg = await result;

    expect([msg.managed, msg.canChange, msg.options]).toEqual([true, false, []]);
  });

  it('drop a queued change whose account was deactivated while it waited', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    runner.mockImplementationOnce(async () => { await held; return { text: 'ok' } as Awaited<ReturnType<AgentRunner>>; });
    const ws = await signIn(USER_KEY);
    await select(ws, 'sel-a', { sessionKey: 'main' });
    const acked = nextMessage(ws, 'chat.ack');
    ws.send(JSON.stringify({ type: 'chat.send', clientMsgId: 'm1', sessionKey: 'main', text: 'hello', model: PRIMARY, modelSessionId: sessionId }));
    await acked;
    ws.send(JSON.stringify({ type: 'chat.model.set', modelReqId: 'w1', selectionId: 'sel-a', sessionKey: 'main', sessionId, model: CHEAP }));
    await db.run('UPDATE users SET active = 0 WHERE id = ?', [USER]);
    release();

    await vi.waitFor(async () => expect(runner).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 50));

    expect(await storedChoice()).toBe(PRIMARY);
  });

  it('report a mismatch found when the turn runs with a code, so the browser can give the message back', async () => {
    runner.mockImplementationOnce(async () => ({ text: 'changed', error: true, modelMismatch: true }) as Awaited<ReturnType<AgentRunner>>);
    const ws = await signIn(USER_KEY);
    await select(ws, 'sel-a', { sessionKey: 'main' });
    const failed = nextMessage(ws, 'chat.error', (m) => typeof m.runId === 'string');

    ws.send(JSON.stringify({ type: 'chat.send', clientMsgId: 'm1', sessionKey: 'main', text: 'hello', model: PRIMARY, modelSessionId: sessionId }));
    const msg = await failed;

    expect([msg.code, msg.clientMsgId]).toEqual(['model_changed', 'm1']);
  });
});
