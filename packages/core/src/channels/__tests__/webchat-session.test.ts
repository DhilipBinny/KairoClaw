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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GatewayConfig } from '@agw/types';
import { INPUT_MAX_LENGTH } from '@agw/security';
import { webchatPlugin, stopWebchatCleanup } from '../webchat.js';
import { resolveWebSelection, webChatId } from '../webchat-session.js';
import { hashApiKey } from '../../auth/keys.js';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { SessionRepository } from '../../db/repositories/session.js';
import type { AgentRunner } from '../types.js';
import { WEB_SELECTION_NOT_FOUND_MESSAGE, WEB_SELECTION_READ_ONLY_MESSAGE, WEBCHAT_FILE_ONLY_PROMPT, WEBCHAT_IMAGES_MAX } from '../../constants.js';

const USER_KEY = `agw_sk_u_${crypto.randomUUID()}`;
const ADMIN_KEY = `agw_sk_a_${crypto.randomUUID()}`;
const USER = crypto.randomUUID();
const ADMIN = crypto.randomUUID();
const OTHER = crypto.randomUUID();

let app: FastifyInstance;
let db: TestDb;
let sessions: SessionRepository;
let runner: ReturnType<typeof vi.fn<AgentRunner>>;
let workspace: string;

/** Smallest PNG the image checks accept (10x10 header). */
function tinyPng(): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(10, 8);
  ihdr.writeUInt32BE(10, 12);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr]);
}

/** A file the test user uploaded, as the upload route would store it. */
function ownUpload(name: string, content: string | Buffer): string {
  const dir = path.join(workspace, 'scopes', USER, 'media');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), content);
  return `scopes/${USER}/media/${name}`;
}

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
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-session-'));
  const config = { gateway: { token: 'gw' }, agent: { workspace } } as unknown as GatewayConfig;
  app = Fastify();
  await app.register(websocket);
  await app.register(webchatPlugin, { db: db as never, config, runner, tenantId: 'test-tenant' });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  stopWebchatCleanup();
  db.close();
  fs.rmSync(workspace, { recursive: true, force: true });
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

  it('names each unusable file and starts no run when a named message attaches one', async () => {
    const ws = await signIn(USER_KEY);
    await select(ws, { sessionKey: 'alpha' });
    const refused = nextMessage(ws, 'chat.error');

    ws.send(JSON.stringify({
      type: 'chat.send', sessionKey: 'alpha', clientMsgId: 'm-3', text: 'look',
      files: [{ path: 'scopes/someone-else/media/x.txt', name: 'x.txt' }],
    }));

    const reply = await refused;
    expect([reply.rejected, runner.mock.calls.length]).toEqual([[{ index: 0, name: 'x.txt', reason: 'unavailable' }], 0]);
    ws.terminate();
  });

  it('sends files without text as a request to look at them', async () => {
    const rel = ownUpload('1-notes.txt', 'meeting notes');
    const ws = await signIn(USER_KEY);
    await select(ws, { sessionKey: 'alpha' });
    const done = nextMessage(ws, 'chat.done');

    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'alpha', clientMsgId: 'm-4', text: '', files: [{ path: rel, name: 'notes.txt' }] }));
    await done;

    const text = runner.mock.calls[0]![0].text;
    expect([text.includes('meeting notes'), text.endsWith(WEBCHAT_FILE_ONLY_PROMPT)]).toEqual([true, true]);
    ws.terminate();
  });

  it('refuses a message with more images than one message may send', async () => {
    const files = Array.from({ length: WEBCHAT_IMAGES_MAX + 1 }, (_, i) => ({ path: ownUpload(`${i}-p.png`, tinyPng()), name: `p${i}.png` }));
    const ws = await signIn(USER_KEY);
    await select(ws, { sessionKey: 'alpha' });
    const refused = nextMessage(ws, 'chat.error');

    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'alpha', clientMsgId: 'm-8', text: 'see', files }));

    const reply = await refused;
    expect([reply.rejected, runner.mock.calls.length]).toEqual([[{ index: WEBCHAT_IMAGES_MAX, name: `p${WEBCHAT_IMAGES_MAX}.png`, reason: 'image_limit' }], 0]);
    ws.terminate();
  });

  it('refuses the whole message when its last file can\'t be read', async () => {
    const rel = ownUpload('1-ok.txt', 'fine');
    const ws = await signIn(USER_KEY);
    await select(ws, { sessionKey: 'alpha' });
    const refused = nextMessage(ws, 'chat.error');

    ws.send(JSON.stringify({
      type: 'chat.send', sessionKey: 'alpha', clientMsgId: 'm-6', text: 'both please',
      files: [{ path: rel, name: 'ok.txt' }, { path: `scopes/${USER}/media/missing.txt`, name: 'missing.txt' }],
    }));

    const reply = await refused;
    expect([reply.clientMsgId, reply.rejected, runner.mock.calls.length]).toEqual(['m-6', [{ index: 1, name: 'missing.txt', reason: 'unavailable' }], 0]);
    ws.terminate();
  });

  it('refuses text that cleanup lengthens past the limit instead of cutting its end', async () => {
    const ws = await signIn(USER_KEY);
    await select(ws, { sessionKey: 'alpha' });
    const refused = nextMessage(ws, 'chat.error');
    // U+0344 normalizes to two characters, pushing the text one past the limit.
    const text = `${'a'.repeat(INPUT_MAX_LENGTH - 3)} \u0344x`;

    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'alpha', clientMsgId: 'm-7', text }));

    expect([(await refused).clientMsgId, runner.mock.calls.length]).toEqual(['m-7', 0]);
    ws.terminate();
  });

  it('refuses text longer than the sanitizer keeps instead of cutting it', async () => {
    const ws = await signIn(USER_KEY);
    await select(ws, { sessionKey: 'alpha' });
    const refused = nextMessage(ws, 'chat.error');

    ws.send(JSON.stringify({ type: 'chat.send', sessionKey: 'alpha', clientMsgId: 'm-5', text: 'x'.repeat(INPUT_MAX_LENGTH + 1) }));

    expect([(await refused).clientMsgId, runner.mock.calls.length]).toEqual(['m-5', 0]);
    ws.terminate();
  });

  it('tells the browser the message limits when it signs in', async () => {
    const ws = await app.injectWS('/ws');
    const ok = nextMessage(ws, 'auth.ok');

    ws.send(JSON.stringify({ type: 'auth', token: USER_KEY }));

    expect((await ok).limits).toMatchObject({ textMaxChars: INPUT_MAX_LENGTH });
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
