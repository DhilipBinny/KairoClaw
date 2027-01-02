/**
 * Through the real /ws handler: a connection keeps the account it signed in
 * with, refuses accounts of another tenant and stops working for an account
 * that was deactivated after it connected.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import type { WebSocket } from '@fastify/websocket';
import crypto from 'node:crypto';
import type { GatewayConfig } from '@agw/types';
import { webchatPlugin, stopWebchatCleanup } from '../webchat.js';
import { hashApiKey } from '../../auth/keys.js';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import type { AgentRunner } from '../types.js';
import { WEBCHAT_ACCOUNT_CHANGED_MESSAGE, WEBCHAT_ACCOUNT_INVALID_MESSAGE, WEBCHAT_TEMPORARY_FAILURE_MESSAGE } from '../../constants.js';

const GATEWAY_TOKEN = `gw-${crypto.randomUUID()}`;
const KEY_A = `agw_sk_a_${crypto.randomUUID()}`;
const KEY_B = `agw_sk_b_${crypto.randomUUID()}`;
const KEY_FOREIGN = `agw_sk_f_${crypto.randomUUID()}`;
const USER_A = crypto.randomUUID();
const USER_B = crypto.randomUUID();
const USER_FOREIGN = crypto.randomUUID();

let app: FastifyInstance;
let db: TestDb;
let runner: ReturnType<typeof vi.fn<AgentRunner>>;

function nextMessage(ws: WebSocket, type: string, skipGreeting = false): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const onMessage = (raw: Buffer) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (msg.type !== type || (skipGreeting && msg.greeting)) return;
      ws.off('message', onMessage);
      resolve(msg);
    };
    ws.on('message', onMessage);
  });
}

function closed(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => ws.once('close', (code: number) => resolve(code)));
}

async function signIn(token: string): Promise<WebSocket> {
  const ws = await app.injectWS('/ws');
  const authed = nextMessage(ws, 'auth.ok', true);
  ws.send(JSON.stringify({ type: 'auth', token }));
  await authed;
  return ws;
}

async function addUser(id: string, tenant: string, key: string, role = 'user'): Promise<void> {
  await db.run(
    `INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES (?, ?, 'u', ?, ?, 1, 0)`,
    [id, tenant, role, hashApiKey(key)],
  );
}

async function startServer(gatewayToken: string | undefined): Promise<void> {
  const config = { gateway: { token: gatewayToken }, agent: { workspace: '/nonexistent' } } as unknown as GatewayConfig;
  app = Fastify();
  await app.register(websocket);
  await app.register(webchatPlugin, { db: db as never, config, runner, tenantId: 'test-tenant' });
  await app.ready();
}

beforeEach(async () => {
  db = createTestDb();
  await db.run(`INSERT INTO tenants (id, name, slug) VALUES ('other-tenant', 'Other', 'other')`);
  await addUser(USER_A, 'test-tenant', KEY_A);
  await addUser(USER_B, 'test-tenant', KEY_B);
  await addUser(USER_FOREIGN, 'other-tenant', KEY_FOREIGN, 'admin');
  runner = vi.fn<AgentRunner>(async () => ({ text: 'ok' }) as Awaited<ReturnType<AgentRunner>>);
});

afterEach(async () => {
  await app.close();
  stopWebchatCleanup();
  db.close();
});

describe('web chat account binding', () => {
  beforeEach(() => startServer(GATEWAY_TOKEN));

  it('refuses an admin key from another tenant', async () => {
    const ws = await app.injectWS('/ws');
    const reply = nextMessage(ws, 'auth.error');
    ws.send(JSON.stringify({ type: 'auth', token: KEY_FOREIGN }));

    expect((await reply).message).toBe('Invalid token');
    ws.terminate();
  });

  it('confirms a repeated sign-in with the same key', async () => {
    const ws = await signIn(KEY_A);
    const reply = nextMessage(ws, 'auth.ok', true);
    ws.send(JSON.stringify({ type: 'auth', token: KEY_A }));

    expect((await reply).type).toBe('auth.ok');
    ws.terminate();
  });

  it('closes the connection when another account signs in on it', async () => {
    const ws = await signIn(KEY_A);
    const reply = nextMessage(ws, 'auth.error');
    const closing = closed(ws);
    ws.send(JSON.stringify({ type: 'auth', token: KEY_B }));

    expect([(await reply).message, await closing]).toEqual([WEBCHAT_ACCOUNT_CHANGED_MESSAGE, 1008]);
  });

  it('stops an open connection whose account was deactivated', async () => {
    const ws = await signIn(KEY_A);
    await db.run('UPDATE users SET active = 0 WHERE id = ?', [USER_A]);
    const reply = nextMessage(ws, 'auth.error');
    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'main', text: 'hello' }));

    expect([(await reply).message, runner.mock.calls.length]).toEqual([WEBCHAT_ACCOUNT_INVALID_MESSAGE, 0]);
    ws.terminate();
  });

  it('stops an open connection whose key was replaced', async () => {
    const ws = await signIn(KEY_A);
    await db.run('UPDATE users SET api_key_hash = ? WHERE id = ?', [hashApiKey(`agw_sk_new_${crypto.randomUUID()}`), USER_A]);
    const reply = nextMessage(ws, 'auth.error');
    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'main', text: 'hello' }));

    expect([(await reply).message, runner.mock.calls.length]).toEqual([WEBCHAT_ACCOUNT_INVALID_MESSAGE, 0]);
    ws.terminate();
  });

  it('closes instead of trusting the account when the check fails', async () => {
    const ws = await signIn(KEY_A);
    vi.spyOn(db, 'get').mockRejectedValueOnce(new Error('database unavailable'));
    const reply = nextMessage(ws, 'error');
    const closing = closed(ws);
    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'main', text: 'hello' }));

    expect([(await reply).message, await closing, runner.mock.calls.length]).toEqual([WEBCHAT_TEMPORARY_FAILURE_MESSAGE, 1011, 0]);
  });

  it('runs a message sent right after sign-in as the signed-in account', async () => {
    const ws = await app.injectWS('/ws');
    const done = nextMessage(ws, 'chat.done');
    ws.send(JSON.stringify({ type: 'auth', token: KEY_A }));
    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'main', text: 'hello' }));
    await done;

    expect(runner.mock.calls[0]![0].chatId).toBe(`web:${USER_A}:main`);
    ws.terminate();
  });

  it('skips a queued message whose connection closed before it could run', async () => {
    let releaseFirst!: () => void;
    runner.mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = () => resolve({ text: 'ok' } as Awaited<ReturnType<AgentRunner>>); }));
    const ws = await signIn(KEY_A);
    const firstStarted = vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(1));
    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'main', text: 'first' }));
    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'main', text: 'second' }));
    await firstStarted;

    ws.terminate();
    await new Promise((resolve) => setTimeout(resolve, 50)); // server sees the close
    releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('refuses a same-account sign-in with a replaced key', async () => {
    const ws = await signIn(KEY_A);
    const newKey = `agw_sk_new_${crypto.randomUUID()}`;
    await db.run('UPDATE users SET api_key_hash = ? WHERE id = ?', [hashApiKey(newKey), USER_A]);
    const reply = nextMessage(ws, 'auth.error');
    ws.send(JSON.stringify({ type: 'auth', token: newKey }));

    expect((await reply).message).toBe(WEBCHAT_ACCOUNT_CHANGED_MESSAGE);
  });

  it('stops an open connection whose account moved to another tenant', async () => {
    const ws = await signIn(KEY_A);
    await db.run(`UPDATE users SET tenant_id = 'other-tenant' WHERE id = ?`, [USER_A]);
    const reply = nextMessage(ws, 'auth.error');
    ws.send(JSON.stringify({ type: 'chat.history', sessionKey: 'main' }));

    expect((await reply).message).toBe(WEBCHAT_ACCOUNT_INVALID_MESSAGE);
    ws.terminate();
  });
});

describe('web chat without a gateway token', () => {
  beforeEach(() => startServer(undefined));

  it('marks the connect-time greeting so clients wait for their own sign-in reply', async () => {
    let greeting: Promise<Record<string, unknown>> | undefined;
    const ws = await app.injectWS('/ws', {}, { onInit: (socket) => { greeting = nextMessage(socket as unknown as WebSocket, 'auth.ok'); } });

    expect((await greeting!).greeting).toBe(true);
    ws.terminate();
  });

  it('refuses a key that matches no account', async () => {
    const ws = await app.injectWS('/ws');
    const reply = nextMessage(ws, 'auth.error');
    ws.send(JSON.stringify({ type: 'auth', token: `agw_sk_unknown_${crypto.randomUUID()}` }));

    expect((await reply).message).toBe('Invalid token');
    ws.terminate();
  });

  it('closes instead of serving anonymously after refusing a key', async () => {
    const ws = await app.injectWS('/ws');
    const closing = closed(ws);
    ws.send(JSON.stringify({ type: 'auth', token: `agw_sk_unknown_${crypto.randomUUID()}` }));
    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'main', text: 'hello' }));

    expect([await closing, runner.mock.calls.length]).toEqual([1008, 0]);
  });

  it('refuses a key from another tenant', async () => {
    const ws = await app.injectWS('/ws');
    const reply = nextMessage(ws, 'auth.error');
    ws.send(JSON.stringify({ type: 'auth', token: KEY_FOREIGN }));

    expect((await reply).message).toBe('Invalid token');
    ws.terminate();
  });

  it('runs messages as the account from the first sign-in', async () => {
    const ws = await signIn(KEY_A);
    const done = nextMessage(ws, 'chat.done');
    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'main', text: 'hello' }));
    await done;

    expect(runner.mock.calls[0]![0].chatId).toBe(`web:${USER_A}:main`);
    ws.terminate();
  });
});
