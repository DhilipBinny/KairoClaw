/**
 * Inbound Telegram files are saved in the conversation's own scope, only after
 * the message passed the sender, group and mention checks.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Context } from 'grammy';
import type { GatewayConfig, InboundMessage } from '@agw/types';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { ATTACHMENT_SCOPE_CHANGED_REPLY } from '../../constants.js';
import { resolveTurnAccount } from '../../auth/turn-account.js';
import { gateTurnScope } from '../../agent/conversation-scope.js';

type Handler = (ctx: Context) => Promise<void>;

const bot = vi.hoisted(() => ({
  handlers: new Map<string, (ctx: unknown) => Promise<void>>(),
  getFile: vi.fn(),
}));

vi.mock('grammy', async (importOriginal) => {
  const original = await importOriginal<object>();
  class FakeBot {
    botInfo = { id: 1, username: 'kairo_bot' };
    api = { getFile: bot.getFile, deleteMyCommands: async () => {}, setMyCommands: async () => {} };
    use(): void {}
    command(): void {}
    catch(): void {}
    start(): void {}
    on(event: string, handler: (ctx: unknown) => Promise<void>): void { bot.handlers.set(event, handler); }
  }
  return { ...original, Bot: FakeBot };
});

const { createTelegramChannel } = await import('../telegram.js');

const TENANT = 'test-tenant';
const SENDER = 4242;
const GROUP = -1005550001;

type Internals = { handleMessage: ReturnType<typeof vi.fn> };

let db: TestDb;
let workspace: string;
let fetchMock: ReturnType<typeof vi.fn>;

function ok(): Response {
  return new Response(new Uint8Array([7, 7, 7]), { status: 200 });
}

function config(telegram: Record<string, unknown>): GatewayConfig {
  return {
    channels: { telegram: { enabled: true, botToken: 'test', allowFrom: [], groupAllowFrom: [], groupsEnabled: true, groupRequireMention: false, ...telegram } },
    agent: { workspace },
  } as unknown as GatewayConfig;
}

async function channel(telegram: Record<string, unknown> = {}, database: unknown = db): Promise<Internals> {
  const ch = createTelegramChannel(config(telegram), database as never, TENANT);
  await ch.start(vi.fn() as never);
  const internals = ch as unknown as Internals;
  internals.handleMessage = vi.fn(async () => {});
  return internals;
}

function ctx(message: Record<string, unknown>, group = false): Context {
  const chat = group ? { id: GROUP, type: 'supergroup', title: 'Team' } : { id: SENDER, type: 'private' };
  return {
    from: { id: SENDER, first_name: 'Sam' }, chat, message: { message_id: 5, date: 0, chat, ...message },
    reply: vi.fn(async () => ({})), replyWithChatAction: vi.fn(async () => true),
  } as unknown as Context;
}

const VOICE = { voice: { file_id: 'v1' } };
const DOCUMENT = { document: { file_id: 'd1', file_name: 'notes.txt', mime_type: 'text/plain' } };
const PHOTO = { photo: [{ file_id: 'p1' }], caption: 'look' };
const IMAGE_DOCUMENT = { document: { file_id: 'i1', file_name: 'scan.png', mime_type: 'image/png' } };

function dispatch(event: string, context: Context): Promise<void> {
  return (bot.handlers.get(event) as Handler)(context);
}

async function linkSender(account = 'acct-1', active = 1): Promise<void> {
  await db.run('INSERT INTO users (id, tenant_id, name, role, active) VALUES (?, ?, ?, ?, ?)', [account, TENANT, 'Sam', 'user', active]);
  await db.run('INSERT INTO sender_links (tenant_id, channel_type, sender_id, user_id, linked_at) VALUES (?, ?, ?, ?, ?)', [TENANT, 'telegram', String(SENDER), account, 'now']);
}

/**
 * A runner that starts with the production gate: the account is resolved
 * again (resolveTurnAccount) after `whileQueued` changed the link, and
 * gateTurnScope refuses a changed attachment scope. The real runner calls the
 * same two functions before any session lookup or model call.
 */
function scopeCheckingRunner(whileQueued: () => Promise<unknown>) {
  return vi.fn(async (inbound: InboundMessage) => {
    await whileQueued();
    const account = await resolveTurnAccount(db as never, TENANT, inbound);
    const { refusal } = gateTurnScope(inbound, account?.id);
    return refusal ?? { text: 'ran' };
  });
}

async function dispatchThrough(runner: ReturnType<typeof scopeCheckingRunner>, event: string, context: Context): Promise<string> {
  const ch = createTelegramChannel(config({}), db as never, TENANT);
  await ch.start(runner as never);
  await dispatch(event, context);
  const result = await runner.mock.results[0]!.value as { text: string };
  return result.text;
}

function savedFiles(scope: string): string[] {
  const dir = path.join(workspace, 'scopes', scope, 'media');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

beforeEach(() => {
  db = createTestDb();
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agw-tg-files-'));
  bot.handlers.clear();
  bot.getFile.mockReset();
  bot.getFile.mockResolvedValue({ file_path: 'files/file_1.dat' });
  fetchMock = vi.fn(async () => ok());
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('Telegram inbound files', () => {
  it('saves a voice note from an unlinked private sender in that sender\'s scope', async () => {
    const ch = await channel();

    await dispatch('message:voice', ctx(VOICE));

    expect(savedFiles(`telegram:${SENDER}`)).toHaveLength(1);
    expect(ch.handleMessage.mock.calls[0]![4]).toEqual({
      chatType: 'private', chatId: `telegram:${SENDER}`, senderId: String(SENDER), senderName: 'Sam', attachmentScope: `telegram:${SENDER}`,
    });
  });

  it('saves a document from a linked private sender in the account scope', async () => {
    await linkSender();
    await channel();

    await dispatch('message:document', ctx(DOCUMENT));

    expect([savedFiles('acct-1').length, savedFiles(`telegram:${SENDER}`).length]).toEqual([1, 0]);
  });

  it('saves a group document in the group scope, not the sender\'s', async () => {
    await channel();

    await dispatch('message:document', ctx(DOCUMENT, true));

    expect([savedFiles(`group_telegram_${GROUP}`).length, savedFiles(`telegram:${SENDER}`).length]).toEqual([1, 0]);
  });

  it('saves a photo that could not be read inline in the conversation scope', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
    const ch = await channel();

    await dispatch('message:photo', ctx(PHOTO));

    expect(savedFiles(`telegram:${SENDER}`)).toHaveLength(1);
    expect(ch.handleMessage.mock.calls[0]![1]).toMatch(/^\[Image saved to scopes\/telegram:4242\/media\/\d+-[0-9a-f]{8}\.dat\] look$/);
  });

  it('downloads nothing from a group that is not enabled', async () => {
    const ch = await channel({ groupsEnabled: false });

    await dispatch('message:voice', ctx(VOICE, true));

    expect([bot.getFile.mock.calls.length, ch.handleMessage.mock.calls.length, fs.readdirSync(workspace)]).toEqual([0, 0, []]);
  });

  it('downloads nothing from a group message that does not mention the bot', async () => {
    const ch = await channel({ groupRequireMention: true });

    await dispatch('message:document', ctx(DOCUMENT, true));

    expect([bot.getFile.mock.calls.length, ch.handleMessage.mock.calls.length]).toEqual([0, 0]);
  });

  it('downloads nothing from a sender outside the allowlist', async () => {
    const ch = await channel({ allowFrom: ['1'] });

    await dispatch('message:voice', ctx(VOICE));

    expect([bot.getFile.mock.calls.length, ch.handleMessage.mock.calls.length]).toEqual([0, 0]);
  });

  it('reports a failed download and writes nothing when the account lookup fails', async () => {
    const failing = { get: vi.fn(async () => { throw new Error('db down'); }), run: vi.fn(async () => ({})), query: vi.fn(async () => []) };
    const ch = await channel({}, failing);

    await dispatch('message:voice', ctx(VOICE));

    expect([ch.handleMessage.mock.calls[0]![1], fs.readdirSync(workspace)]).toEqual(['[Voice message received but download failed]', []]);
  });

  it('fetches no photo from a group that is not enabled', async () => {
    const ch = await channel({ groupsEnabled: false });

    await dispatch('message:photo', ctx(PHOTO, true));

    expect([bot.getFile.mock.calls.length, fetchMock.mock.calls.length, ch.handleMessage.mock.calls.length]).toEqual([0, 0, 0]);
  });

  it('fetches no image document from a sender outside the allowlist', async () => {
    const ch = await channel({ allowFrom: ['1'] });

    await dispatch('message:document', ctx(IMAGE_DOCUMENT));

    expect([bot.getFile.mock.calls.length, fetchMock.mock.calls.length, ch.handleMessage.mock.calls.length]).toEqual([0, 0, 0]);
  });

  it('seeds the sender profile when the first message is a file', async () => {
    await channel();

    await dispatch('message:voice', ctx(VOICE));

    expect(fs.readFileSync(path.join(workspace, 'scopes', `telegram:${SENDER}`, 'USER.md'), 'utf8')).toContain('**Name**: Sam');
  });

  it('keeps an existing sender profile', async () => {
    fs.mkdirSync(path.join(workspace, 'scopes', `telegram:${SENDER}`), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'scopes', `telegram:${SENDER}`, 'USER.md'), 'prefers short answers');
    await channel();

    await dispatch('message:voice', ctx(VOICE));

    expect(fs.readFileSync(path.join(workspace, 'scopes', `telegram:${SENDER}`, 'USER.md'), 'utf8')).toBe('prefers short answers');
  });

  it('gives a group scope no profile', async () => {
    await channel();

    await dispatch('message:voice', ctx(VOICE, true));

    expect(fs.existsSync(path.join(workspace, 'scopes', `group_telegram_${GROUP}`, 'USER.md'))).toBe(false);
  });
});

describe('Telegram attachment scope at dispatch', () => {
  it('runs a turn whose sender link did not change', async () => {
    const text = await dispatchThrough(scopeCheckingRunner(async () => {}), 'message:voice', ctx(VOICE));

    expect(text).toBe('ran');
  });

  it('refuses a turn whose sender was linked while it was queued', async () => {
    const text = await dispatchThrough(scopeCheckingRunner(() => linkSender()), 'message:voice', ctx(VOICE));

    expect(text).toBe(ATTACHMENT_SCOPE_CHANGED_REPLY);
  });

  it('refuses a turn whose sender was unlinked while it was queued', async () => {
    await linkSender();

    const text = await dispatchThrough(scopeCheckingRunner(() => db.run('DELETE FROM sender_links')), 'message:document', ctx(DOCUMENT));

    expect(text).toBe(ATTACHMENT_SCOPE_CHANGED_REPLY);
  });

  it('refuses a turn whose account was deactivated while it was queued', async () => {
    await linkSender();

    const text = await dispatchThrough(scopeCheckingRunner(() => db.run('UPDATE users SET active = 0')), 'message:voice', ctx(VOICE));

    expect(text).toBe(ATTACHMENT_SCOPE_CHANGED_REPLY);
  });

  it('runs a group turn even when the sender was linked while it was queued', async () => {
    const text = await dispatchThrough(scopeCheckingRunner(() => linkSender()), 'message:voice', ctx(VOICE, true));

    expect(text).toBe('ran');
  });

  it('passes the saved scope with the turn', async () => {
    const runner = scopeCheckingRunner(async () => {});

    await dispatchThrough(runner, 'message:voice', ctx(VOICE));

    expect((runner.mock.calls[0]![0] as InboundMessage).attachmentScope).toBe(`telegram:${SENDER}`);
  });

  it('refuses a turn whose sender was relinked to another account while it was queued', async () => {
    await linkSender('acct-a');
    const relink = async () => {
      await db.run('INSERT INTO users (id, tenant_id, name, role) VALUES (?, ?, ?, ?)', ['acct-b', TENANT, 'Other', 'user']);
      await db.run('UPDATE sender_links SET user_id = ?', ['acct-b']);
    };

    const text = await dispatchThrough(scopeCheckingRunner(relink), 'message:document', ctx(DOCUMENT));

    expect(text).toBe(ATTACHMENT_SCOPE_CHANGED_REPLY);
  });
});

describe('Telegram document previews', () => {
  it('shows each upload its own saved path when two share a name', async () => {
    const ch = await channel();

    await dispatch('message:document', ctx(DOCUMENT));
    await dispatch('message:document', ctx(DOCUMENT));

    const paths = ch.handleMessage.mock.calls.map((c) => /File saved at: (\S+)/.exec(c[1] as string)?.[1]);
    expect([new Set(paths).size, paths.every((p) => p !== undefined && fs.existsSync(path.join(workspace, p)))]).toEqual([2, true]);
  });
});
