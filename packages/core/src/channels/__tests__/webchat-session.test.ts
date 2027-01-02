/**
 * Choosing which web conversation a connection sends to: own chats are
 * writable, someone else's or older copies are read-only, and unknown ids
 * never fall back to the key.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import type { WebSocket } from '@fastify/websocket';
import crypto from 'node:crypto';
import type { GatewayConfig } from '@agw/types';
import { webchatPlugin, stopWebchatCleanup } from '../webchat.js';
import { resolveWebSelection, webChatId } from '../webchat-session.js';
import { hashApiKey } from '../../auth/keys.js';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { SessionRepository } from '../../db/repositories/session.js';
import type { AgentRunner } from '../types.js';
import { WEB_SELECTION_NOT_FOUND_MESSAGE, WEB_SELECTION_READ_ONLY_MESSAGE } from '../../constants.js';

const USER_KEY = `agw_sk_u_${crypto.randomUUID()}`;
const ADMIN_KEY = `agw_sk_a_${crypto.randomUUID()}`;
const USER = crypto.randomUUID();
const ADMIN = crypto.randomUUID();
const OTHER = crypto.randomUUID();

let app: FastifyInstance;
let db: TestDb;
let sessions: SessionRepository;
let runner: ReturnType<typeof vi.fn<AgentRunner>>;

async function addUser(id: string, key: string, role: string): Promise<void> {
  await db.run(
    `INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES (?, 'test-tenant', 'u', ?, ?, 1, 0)`,
    [id, role, hashApiKey(key)],
  );
}

async function addSession(owner: string, key: string): Promise<string> {
  const id = crypto.randomUUID();
  await sessions.create({ id, tenantId: 'test-tenant', userId: owner, channel: 'web', chatId: webChatId(owner, key) });
  return id;
}

function nextMessage(ws: WebSocket, type: string): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const onMessage = (raw: Buffer) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (msg.type !== type || msg.greeting) return;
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

async function select(ws: WebSocket, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const reply = new Promise<Record<string, unknown>>((resolve) => {
    const onMessage = (raw: Buffer) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (msg.type !== 'chat.selected' && msg.type !== 'chat.select.error') return;
      ws.off('message', onMessage);
      resolve(msg);
    };
    ws.on('message', onMessage);
  });
  ws.send(JSON.stringify({ type: 'chat.select', selectionId: 's1', ...payload }));
  return reply;
}

beforeEach(async () => {
  db = createTestDb();
  sessions = new SessionRepository(db as never);
  await addUser(USER, USER_KEY, 'user');
  await addUser(ADMIN, ADMIN_KEY, 'admin');
  await addUser(OTHER, `agw_sk_o_${crypto.randomUUID()}`, 'user');
  runner = vi.fn<AgentRunner>(async () => ({ text: 'ok' }) as Awaited<ReturnType<AgentRunner>>);
  const config = { gateway: { token: 'gw' }, agent: { workspace: '/nonexistent' } } as unknown as GatewayConfig;
  app = Fastify();
  await app.register(websocket);
  await app.register(webchatPlugin, { db: db as never, config, runner, tenantId: 'test-tenant' });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  stopWebchatCleanup();
  db.close();
});

describe('resolveWebSelection', () => {
  it('treats a key without an id as the caller\'s own writable chat', async () => {
    const result = await resolveWebSelection(sessions, { tenantId: 'test-tenant', clientId: USER, clientRole: 'user', sessionKey: 'fresh' });

    expect(result).toEqual({ ok: true, sessionKey: 'fresh', sessionId: null, writable: true });
  });

  it('opens the caller\'s own current session as writable', async () => {
    const id = await addSession(USER, 'main');

    const result = await resolveWebSelection(sessions, { tenantId: 'test-tenant', clientId: USER, clientRole: 'user', sessionKey: 'main', sessionId: id });

    expect(result).toEqual({ ok: true, sessionKey: 'main', sessionId: id, writable: true });
  });

  it('opens another user\'s chat for an admin as read-only', async () => {
    const id = await addSession(OTHER, 'main');

    const result = await resolveWebSelection(sessions, { tenantId: 'test-tenant', clientId: ADMIN, clientRole: 'admin', sessionKey: 'main', sessionId: id });

    expect(result).toEqual({ ok: true, sessionKey: 'main', sessionId: id, writable: false });
  });

  it('refuses another user\'s chat for a non-admin', async () => {
    const id = await addSession(OTHER, 'main');

    const result = await resolveWebSelection(sessions, { tenantId: 'test-tenant', clientId: USER, clientRole: 'user', sessionKey: 'main', sessionId: id });

    expect(result).toEqual({ ok: false, message: WEB_SELECTION_NOT_FOUND_MESSAGE });
  });

  it('does not fall back to the key for an unknown id', async () => {
    await addSession(USER, 'main');

    const result = await resolveWebSelection(sessions, { tenantId: 'test-tenant', clientId: USER, clientRole: 'user', sessionKey: 'main', sessionId: crypto.randomUUID() });

    expect(result.ok).toBe(false);
  });

  it('rejects a malformed key', async () => {
    const result = await resolveWebSelection(sessions, { tenantId: 'test-tenant', clientId: USER, clientRole: 'user', sessionKey: 'a:b' });

    expect(result.ok).toBe(false);
  });
});

describe('chat.select over the socket', () => {
  it('lets a connection switch chats and keep sending', async () => {
    const ws = await signIn(USER_KEY);
    const first = nextMessage(ws, 'chat.done');
    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'one', text: 'hi' }));
    await first;
    await select(ws, { sessionKey: 'two' });
    const second = nextMessage(ws, 'chat.done');

    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'two', text: 'hi again' }));
    await second;

    expect(runner.mock.calls.map((c) => c[0].chatId)).toEqual([webChatId(USER, 'one'), webChatId(USER, 'two')]);
    ws.terminate();
  });

  it('keeps the last selection sent even when an earlier one finishes checking later', async () => {
    const ws = await signIn(USER_KEY);
    const realGet = db.get.bind(db);
    let releaseFirst!: () => void;
    const held = new Promise<void>((resolve) => { releaseFirst = resolve; });
    vi.spyOn(db, 'get').mockImplementationOnce(async (sql, params) => { await held; return realGet(sql, params); });
    const selectedB = nextMessage(ws, 'chat.selected');
    ws.send(JSON.stringify({ type: 'chat.select', selectionId: 'a', sessionKey: 'alpha' }));
    ws.send(JSON.stringify({ type: 'chat.select', selectionId: 'b', sessionKey: 'beta' }));
    await selectedB;
    releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const done = nextMessage(ws, 'chat.done');

    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'beta', text: 'hi' }));
    await done;

    expect(runner.mock.calls[0]![0].chatId).toBe(webChatId(USER, 'beta'));
    ws.terminate();
  });

  it('reports the session a new chat\'s first turn created', async () => {
    runner.mockResolvedValueOnce({ text: 'ok', sessionId: 'session-new' } as Awaited<ReturnType<AgentRunner>>);
    const ws = await signIn(USER_KEY);
    await select(ws, { sessionKey: 'fresh' });
    const done = nextMessage(ws, 'chat.done');

    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'fresh', text: 'hi' }));

    expect((await done).sessionId).toBe('session-new');
    ws.terminate();
  });

  it('does not read a session named by its id as the key once the client selects', async () => {
    const id = await addSession(USER, 'main');
    const ws = await signIn(USER_KEY);
    await select(ws, { sessionKey: id });
    const history = nextMessage(ws, 'chat.history.result');

    ws.send(JSON.stringify({ type: 'chat.history', sessionKey: id, historyId: 'h1' }));

    expect([(await history).sessionId, (await history).historyId]).toEqual([undefined, 'h1']);
    ws.terminate();
  });

  it('names the refused message when a send is rejected before it runs', async () => {
    const ws = await signIn(USER_KEY);
    await select(ws, { sessionKey: 'alpha' });
    const refused = nextMessage(ws, 'chat.error');

    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'alpha', clientMsgId: 'm-1', text: '   ' }));

    expect((await refused).clientMsgId).toBe('m-1');
    ws.terminate();
  });

  it('names the accepted message on its acknowledgement', async () => {
    const ws = await signIn(USER_KEY);
    await select(ws, { sessionKey: 'alpha' });
    const ack = nextMessage(ws, 'chat.ack');

    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'alpha', clientMsgId: 'm-2', text: 'hi' }));

    expect((await ack).clientMsgId).toBe('m-2');
    ws.terminate();
  });

  it('reports a selected stored chat that no longer exists as not found', async () => {
    const ws = await signIn(USER_KEY);
    await select(ws, { sessionKey: 'alpha' });
    const history = nextMessage(ws, 'chat.history.result');

    ws.send(JSON.stringify({ type: 'chat.history', sessionKey: 'alpha', sessionId: 'gone', historyId: 'h2' }));

    expect([(await history).found, (await history).historyId]).toEqual([false, 'h2']);
    ws.terminate();
  });

  it('refuses to send into a read-only chat', async () => {
    const id = await addSession(OTHER, 'main');
    const ws = await signIn(ADMIN_KEY);
    await select(ws, { sessionKey: 'main', sessionId: id });
    const reply = nextMessage(ws, 'chat.error');

    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'main', text: 'hi' }));

    expect([(await reply).message, runner.mock.calls.length]).toEqual([WEB_SELECTION_READ_ONLY_MESSAGE, 0]);
    ws.terminate();
  });

  it('echoes the selection id so the browser can ignore stale replies', async () => {
    const ws = await signIn(USER_KEY);

    const reply = await select(ws, { sessionKey: 'main' });

    expect([reply.type, reply.selectionId]).toEqual(['chat.selected', 's1']);
    ws.terminate();
  });
});
