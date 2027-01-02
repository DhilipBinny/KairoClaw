import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import type { DatabaseAdapter } from '../../db/index.js';
import { resolveConversationScope, resolveChannelAccount } from '../../agent/conversation-scope.js';
import { getScopedMediaDir, safeInboundExtension, saveInboundMedia } from '../scoped-dir.js';

const TENANT = 'test-tenant';
const OTHER_TENANT = 'other-tenant';
const ACCOUNT = 'acct-1';
const GROUP_CHAT = 'telegram:-1001234';
const BYTES = new Uint8Array([1, 2, 3]);

let db: TestDb;
let workspace: string;

function adapter(): DatabaseAdapter {
  return db as unknown as DatabaseAdapter;
}

async function addAccount(id: string, tenant: string, active = 1): Promise<void> {
  await db.run('INSERT INTO users (id, tenant_id, name, role, active) VALUES (?, ?, ?, ?, ?)', [id, tenant, id, 'user', active]);
}

async function link(tenant: string, channel: string, sender: string, account: string): Promise<void> {
  await db.run(
    'INSERT INTO sender_links (tenant_id, channel_type, sender_id, user_id, linked_at) VALUES (?, ?, ?, ?, ?)',
    [tenant, channel, sender, account, new Date().toISOString()],
  );
}

function privateChat(sender: string | undefined, channel = 'telegram') {
  return { channel, chatId: `${channel}:${sender ?? ''}`, senderId: sender, isGroup: false };
}

beforeEach(async () => {
  db = createTestDb();
  await db.run(`INSERT INTO tenants (id, name, slug) VALUES (?, 'Other', 'other')`, [OTHER_TENANT]);
  await addAccount(ACCOUNT, TENANT);
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agw-scoped-dir-'));
});

afterEach(() => {
  db.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('resolveConversationScope', () => {
  it('uses the account scope for a linked private sender', async () => {
    await link(TENANT, 'telegram', '111', ACCOUNT);

    const scope = await resolveConversationScope(adapter(), TENANT, privateChat('111'));

    expect(scope).toBe(ACCOUNT);
  });

  it('uses the channel sender scope for an unlinked private sender', async () => {
    const scope = await resolveConversationScope(adapter(), TENANT, privateChat('222'));

    expect(scope).toBe('telegram:222');
  });

  it('does not apply a link made on another channel', async () => {
    await link(TENANT, 'telegram', '111', ACCOUNT);

    const scope = await resolveConversationScope(adapter(), TENANT, privateChat('111', 'whatsapp'));

    expect(scope).toBe('whatsapp:111');
  });

  it('does not apply a link from another tenant', async () => {
    await addAccount('acct-other', OTHER_TENANT);
    await link(OTHER_TENANT, 'telegram', '111', 'acct-other');

    const scope = await resolveConversationScope(adapter(), TENANT, privateChat('111'));

    expect(scope).toBe('telegram:111');
  });

  it('does not apply a link to an inactive account', async () => {
    await addAccount('acct-off', TENANT, 0);
    await link(TENANT, 'telegram', '333', 'acct-off');

    const scope = await resolveConversationScope(adapter(), TENANT, privateChat('333'));

    expect(scope).toBe('telegram:333');
  });

  it('uses the group scope for a linked sender in a group', async () => {
    await link(TENANT, 'telegram', '111', ACCOUNT);

    const scope = await resolveConversationScope(adapter(), TENANT, { channel: 'telegram', chatId: GROUP_CHAT, senderId: '111', isGroup: true });

    expect(scope).toBe('group_telegram_-1001234');
  });

  it('uses the group scope for an unlinked sender in a group', async () => {
    const scope = await resolveConversationScope(adapter(), TENANT, { channel: 'telegram', chatId: GROUP_CHAT, senderId: '999', isGroup: true });

    expect(scope).toBe('group_telegram_-1001234');
  });

  it('uses the group scope for a WhatsApp group', async () => {
    const scope = await resolveConversationScope(adapter(), TENANT, { channel: 'whatsapp', chatId: 'whatsapp:12036300@g.us', senderId: '6500', isGroup: true });

    expect(scope).toBe('group_whatsapp_12036300@g.us');
  });

  it('refuses a group flag that disagrees with the chat ID', async () => {
    const scope = await resolveConversationScope(adapter(), TENANT, { channel: 'telegram', chatId: 'telegram:555', senderId: '555', isGroup: true });

    expect(scope).toBeNull();
  });

  it('refuses a private chat with no sender', async () => {
    const scope = await resolveConversationScope(adapter(), TENANT, privateChat(undefined));

    expect(scope).toBeNull();
  });

  it('refuses a private chat when there is no database', async () => {
    const scope = await resolveConversationScope(undefined, TENANT, privateChat('222'));

    expect(scope).toBeNull();
  });

  it('refuses a private chat when the account lookup fails', async () => {
    const failing = { get: vi.fn(async () => { throw new Error('db down'); }) } as unknown as DatabaseAdapter;

    const scope = await resolveConversationScope(failing, TENANT, privateChat('111'));

    expect(scope).toBeNull();
  });

  it('refuses a sender ID that would leave the scopes folder', async () => {
    const scope = await resolveConversationScope(adapter(), TENANT, privateChat('../x'));

    expect(scope).toBeNull();
  });
});

describe('resolveChannelAccount', () => {
  it('reports a failed lookup apart from a missing link', async () => {
    const failing = { get: vi.fn(async () => { throw new Error('db down'); }) } as unknown as DatabaseAdapter;

    const results = [
      await resolveChannelAccount(adapter(), TENANT, 'telegram', '404'),
      await resolveChannelAccount(failing, TENANT, 'telegram', '404'),
    ];

    expect(results).toEqual([{ ok: true, accountId: null }, { ok: false }]);
  });
});

describe('getScopedMediaDir', () => {
  it('creates the scope media folder', async () => {
    const dir = await getScopedMediaDir(workspace, 'telegram:222');

    expect(dir).toBe(path.join(fs.realpathSync(workspace), 'scopes', 'telegram:222', 'media'));
  });

  it('seeds a profile for a new private scope', async () => {
    await getScopedMediaDir(workspace, 'telegram:222', { name: 'Sam', channel: 'telegram', userId: '222' });

    expect(fs.readFileSync(path.join(workspace, 'scopes', 'telegram:222', 'USER.md'), 'utf8')).toContain('**ID**: 222');
  });

  it('keeps the profile of an existing scope', async () => {
    fs.mkdirSync(path.join(workspace, 'scopes', 'telegram:222'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'scopes', 'telegram:222', 'USER.md'), 'mine');

    await getScopedMediaDir(workspace, 'telegram:222', { name: 'Sam', channel: 'telegram', userId: '222' });

    expect(fs.readFileSync(path.join(workspace, 'scopes', 'telegram:222', 'USER.md'), 'utf8')).toBe('mine');
  });

  it('gives a group scope no profile', async () => {
    await getScopedMediaDir(workspace, 'group_telegram_-1001', { name: 'Sam', channel: 'telegram', userId: '222' });

    expect(fs.existsSync(path.join(workspace, 'scopes', 'group_telegram_-1001', 'USER.md'))).toBe(false);
  });

  it('refuses a missing scope', async () => {
    const dir = await getScopedMediaDir(workspace, null);

    expect(dir).toBeNull();
  });

  it('refuses an unsafe scope key', async () => {
    const dir = await getScopedMediaDir(workspace, '..');

    expect(dir).toBeNull();
  });

  it('refuses a media folder that is a symlink', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agw-outside-'));
    fs.mkdirSync(path.join(workspace, 'scopes', 'telegram:222'), { recursive: true });
    fs.symlinkSync(outside, path.join(workspace, 'scopes', 'telegram:222', 'media'));

    const dir = await getScopedMediaDir(workspace, 'telegram:222');

    fs.rmSync(outside, { recursive: true, force: true });
    expect(dir).toBeNull();
  });
});

describe('saveInboundMedia', () => {
  it('saves into the scope media folder, readable only by the server user', async () => {
    const saved = await saveInboundMedia(workspace, ACCOUNT, BYTES, '.pdf');

    expect([path.dirname(saved!), fs.statSync(saved!).mode & 0o777]).toEqual([
      path.join(fs.realpathSync(workspace), 'scopes', ACCOUNT, 'media'),
      0o600,
    ]);
  });

  it('gives two files saved in the same millisecond different names', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);

    const first = await saveInboundMedia(workspace, ACCOUNT, BYTES, '.ogg');
    const second = await saveInboundMedia(workspace, ACCOUNT, BYTES, '.ogg');

    vi.restoreAllMocks();
    expect(first).not.toBe(second);
  });

  it('replaces an unsafe extension', async () => {
    const saved = await saveInboundMedia(workspace, ACCOUNT, BYTES, '.x/../y');

    expect(path.extname(saved!)).toBe('.bin');
  });

  it('saves nothing without a scope', async () => {
    const saved = await saveInboundMedia(workspace, null, BYTES, '.pdf');

    expect([saved, fs.existsSync(path.join(workspace, 'shared'))]).toEqual([null, false]);
  });
});

describe('safeInboundExtension', () => {
  it.each([
    [['documents/file_1.OGA', 'voice.ogg'], '.oga'],
    [['noext', 'Report.pdf'], '.pdf'],
    [['noext', 'evil.p$p'], '.bin'],
    [[undefined], '.bin'],
  ])('picks the first safe extension from %j', (candidates, expected) => {
    expect(safeInboundExtension(...candidates)).toBe(expected);
  });
});
