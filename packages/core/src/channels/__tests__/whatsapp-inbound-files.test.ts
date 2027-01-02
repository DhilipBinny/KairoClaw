/**
 * Inbound WhatsApp files are saved in the conversation's own scope: the
 * group's in a group, the sender's resolved phone in a private chat.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WAMessage, proto } from 'baileys';
import type { GatewayConfig, InboundMessage } from '@agw/types';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { ATTACHMENT_SCOPE_CHANGED_REPLY } from '../../constants.js';
import { resolveTurnAccount } from '../../auth/turn-account.js';
import { gateTurnScope } from '../../agent/conversation-scope.js';

const baileys = vi.hoisted(() => ({
  downloadMediaMessage: vi.fn(),
}));

vi.mock('baileys', async (importOriginal) => ({ ...(await importOriginal<object>()), ...baileys }));

const { createWhatsAppChannel } = await import('../whatsapp.js');

const TENANT = 'test-tenant';
const OWN_PHONE = '6500000001';
const SENDER = '6500000002';
const SENDER_LID = '300000000000009';
const GROUP = '120363000000000001@g.us';
const BYTES = Buffer.from([7, 7, 7]);

type Internals = {
  sock: unknown;
  runner: ReturnType<typeof vi.fn>;
  connectedPhone: string;
  ownJid: string;
  lidToPhone: Map<string, string>;
  handleMessage(msg: WAMessage): Promise<void>;
};

let db: TestDb;
let workspace: string;

function channel(): Internals {
  const config = {
    channels: { whatsapp: { allowFrom: [], groupAllowFrom: [], groupsEnabled: true, groupRequireMention: false, groupRequireAllowFrom: false, sendReadReceipts: false } },
    agent: { workspace },
  } as unknown as GatewayConfig;
  const ch = createWhatsAppChannel(config, db as never, TENANT) as unknown as Internals;
  ch.sock = { user: { id: `${OWN_PHONE}:3@s.whatsapp.net` }, sendPresenceUpdate: vi.fn(async () => {}), sendMessage: vi.fn(async () => ({})), readMessages: vi.fn(), updateMediaMessage: vi.fn() };
  ch.runner = vi.fn(async () => ({ text: '' }));
  ch.connectedPhone = OWN_PHONE;
  ch.ownJid = `${OWN_PHONE}@s.whatsapp.net`;
  return settlesReplies(ch);
}

/** Replies run in the background; make each handled message wait for its reply, as these tests check it. */
function settlesReplies(ch: Internals): Internals {
  const internal = ch as unknown as { handleMessage: Internals['handleMessage']; turns: { drain(ms: number): Promise<void> } };
  const handle = internal.handleMessage.bind(ch);
  internal.handleMessage = async (...args: Parameters<Internals['handleMessage']>) => {
    await handle(...args);
    await internal.turns.drain(5_000);
  };
  return ch;
}

function message(content: proto.IMessage, remoteJid = `${SENDER}@s.whatsapp.net`, participant?: string): WAMessage {
  return { key: { remoteJid, participant, fromMe: false, id: 'M1' }, pushName: 'Sam', message: content } as WAMessage;
}

function savedFiles(scope: string): string[] {
  const dir = path.join(workspace, 'scopes', scope, 'media');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

function inboundOf(ch: Internals): InboundMessage {
  return ch.runner.mock.calls[0]![0] as InboundMessage;
}

async function linkSender(): Promise<void> {
  await db.run('INSERT INTO users (id, tenant_id, name, role) VALUES (?, ?, ?, ?)', ['acct-1', TENANT, 'Sam', 'user']);
  await db.run('INSERT INTO sender_links (tenant_id, channel_type, sender_id, user_id, linked_at) VALUES (?, ?, ?, ?, ?)', [TENANT, 'whatsapp', SENDER, 'acct-1', 'now']);
}

/** Starts with the production gate: resolveTurnAccount after `whileQueued`, then gateTurnScope. */
function scopeCheckingRunner(whileQueued: () => Promise<unknown>) {
  return vi.fn(async (inbound: InboundMessage) => {
    await whileQueued();
    const account = await resolveTurnAccount(db as never, TENANT, inbound);
    const { refusal } = gateTurnScope(inbound, account?.id);
    return refusal ?? { text: 'ran' };
  });
}

async function dispatchThrough(runner: ReturnType<typeof scopeCheckingRunner>, msg: WAMessage): Promise<string> {
  const ch = channel();
  ch.runner = runner;
  await ch.handleMessage(msg);
  return ((await runner.mock.results[0]!.value) as { text: string }).text;
}

const DOCUMENT = { documentMessage: { fileName: 'notes.TXT', mimetype: 'text/plain' } };

beforeEach(() => {
  db = createTestDb();
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agw-wa-files-'));
  baileys.downloadMediaMessage.mockReset();
  baileys.downloadMediaMessage.mockResolvedValue(BYTES);
});

afterEach(() => {
  db.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('WhatsApp inbound files', () => {
  it.each([
    ['a document', DOCUMENT, '.txt'],
    ['a voice note', { audioMessage: { mimetype: 'audio/ogg' } }, '.ogg'],
    ['a video', { videoMessage: { caption: 'clip' } }, '.mp4'],
  ])('saves %s from an unlinked private sender in that sender\'s scope', async (_label, content, ext) => {
    const ch = channel();

    await ch.handleMessage(message(content));

    expect(savedFiles(`whatsapp:${SENDER}`).map((f) => path.extname(f))).toEqual([ext]);
  });

  it('saves an image that could not be read inline in the conversation scope', async () => {
    baileys.downloadMediaMessage.mockRejectedValueOnce(new Error('expired'));
    const ch = channel();

    await ch.handleMessage(message({ imageMessage: { caption: 'look' } }));

    expect(savedFiles(`whatsapp:${SENDER}`)).toHaveLength(1);
    expect(inboundOf(ch).text).toMatch(/^\[Image saved to scopes\/whatsapp:6500000002\/media\/\d+-[0-9a-f]{8}\.jpg\] look$/);
  });

  it('saves an image document that could not be read inline in the conversation scope', async () => {
    baileys.downloadMediaMessage.mockRejectedValueOnce(new Error('expired'));
    const ch = channel();

    await ch.handleMessage(message({ documentMessage: { fileName: 'scan.png', mimetype: 'image/png' } }));

    expect(savedFiles(`whatsapp:${SENDER}`).map((f) => path.extname(f))).toEqual(['.png']);
  });

  it('saves a group document in the group scope, not the sender\'s', async () => {
    const ch = channel();

    await ch.handleMessage(message(DOCUMENT, GROUP, `${SENDER}@s.whatsapp.net`));

    expect([savedFiles('group_whatsapp_120363000000000001@g.us').length, savedFiles(`whatsapp:${SENDER}`).length]).toEqual([1, 0]);
  });

  it('saves a document from a LID sender under the resolved phone, matching the turn', async () => {
    const ch = channel();
    ch.lidToPhone.set(SENDER_LID, SENDER);

    await ch.handleMessage(message(DOCUMENT, `${SENDER_LID}@lid`));

    expect([savedFiles(`whatsapp:${SENDER}`).length, inboundOf(ch).chatId]).toEqual([1, `whatsapp:${SENDER}@s.whatsapp.net`]);
  });

  it('saves a document from a linked private sender in the account scope', async () => {
    await linkSender();
    const ch = channel();

    await ch.handleMessage(message(DOCUMENT));

    expect([savedFiles('acct-1').length, savedFiles(`whatsapp:${SENDER}`).length]).toEqual([1, 0]);
  });

  it('keeps the caption and writes nothing when the account lookup fails', async () => {
    const ch = channel();
    db.close();

    await ch.handleMessage(message({ videoMessage: { caption: 'clip' } }));

    expect([inboundOf(ch).text, fs.readdirSync(workspace)]).toEqual(['clip', []]);
  });

  it('seeds the sender profile when the first message is a file', async () => {
    const ch = channel();

    await ch.handleMessage(message(DOCUMENT));

    expect(fs.readFileSync(path.join(workspace, 'scopes', `whatsapp:${SENDER}`, 'USER.md'), 'utf8')).toContain('**Name**: Sam');
  });
});

describe('WhatsApp attachment scope at dispatch', () => {
  it('runs a turn whose sender link did not change', async () => {
    const text = await dispatchThrough(scopeCheckingRunner(async () => {}), message(DOCUMENT));

    expect(text).toBe('ran');
  });

  it('refuses a turn whose sender was linked while it was queued', async () => {
    const text = await dispatchThrough(scopeCheckingRunner(() => linkSender()), message(DOCUMENT));

    expect(text).toBe(ATTACHMENT_SCOPE_CHANGED_REPLY);
  });

  it('refuses a turn whose sender was unlinked while it was queued', async () => {
    await linkSender();

    const text = await dispatchThrough(scopeCheckingRunner(() => db.run('DELETE FROM sender_links')), message({ audioMessage: { mimetype: 'audio/ogg' } }));

    expect(text).toBe(ATTACHMENT_SCOPE_CHANGED_REPLY);
  });

  it('refuses a turn whose account was deactivated while it was queued', async () => {
    await linkSender();

    const text = await dispatchThrough(scopeCheckingRunner(() => db.run('UPDATE users SET active = 0')), message(DOCUMENT));

    expect(text).toBe(ATTACHMENT_SCOPE_CHANGED_REPLY);
  });

  it('runs a group turn even when the sender was linked while it was queued', async () => {
    const text = await dispatchThrough(scopeCheckingRunner(() => linkSender()), message(DOCUMENT, GROUP, `${SENDER}@s.whatsapp.net`));

    expect(text).toBe('ran');
  });

  it('carries no attachment scope when nothing was saved', async () => {
    const ch = channel();
    db.close();

    await ch.handleMessage(message({ videoMessage: { caption: 'clip' } }));

    expect(inboundOf(ch).attachmentScope).toBeUndefined();
  });

  it('refuses a turn whose sender was relinked to another account while it was queued', async () => {
    await linkSender();
    const relink = async () => {
      await db.run('INSERT INTO users (id, tenant_id, name, role) VALUES (?, ?, ?, ?)', ['acct-b', TENANT, 'Other', 'user']);
      await db.run('UPDATE sender_links SET user_id = ?', ['acct-b']);
    };

    const text = await dispatchThrough(scopeCheckingRunner(relink), message(DOCUMENT));

    expect(text).toBe(ATTACHMENT_SCOPE_CHANGED_REPLY);
  });

  it('shows each upload its own saved path when two share a name', async () => {
    const ch = channel();

    await ch.handleMessage(message(DOCUMENT));
    await ch.handleMessage(message(DOCUMENT));

    const paths = ch.runner.mock.calls.map((c) => /File saved at: (\S+)/.exec((c[0] as InboundMessage).text)?.[1]);
    expect([new Set(paths).size, paths.every((p) => p !== undefined && fs.existsSync(path.join(workspace, p)))]).toEqual([2, true]);
  });
});
