import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { GatewayConfig, InboundMessage } from '@agw/types';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { SessionRepository, type SessionRow } from '../../db/repositories/session.js';
import { MessageRepository } from '../../db/repositories/message.js';
import { handleSlashCommand } from '../slash-commands.js';
import { derivePrivateActor, type TurnIdentity } from '../private-actor.js';
import { resolveTurnAccount } from '../../auth/turn-account.js';

const TENANT = 'test-tenant';
const OWNER = { id: 'user-owner', role: 'user', elevated: false };
const ADMIN = { id: 'user-admin', role: 'admin', elevated: true };
const DENIED = 'Session lists are only available to a linked account in a private chat.';
const config = { model: { primary: 'test/model' }, agent: { workspace: '' } } as unknown as GatewayConfig;

let db: TestDb;
let sessions: SessionRepository;

const inbound = (channel: string, chatId: string, userId?: string): InboundMessage => ({ text: '/sessions', channel, chatId, userId });

async function runSessions(identity: TurnIdentity, msg: InboundMessage, session: SessionRow): Promise<string | undefined> {
  const result = await handleSlashCommand('/sessions', '', {
    db: db as never, config, session, tenantId: TENANT, userId: identity.userId, actor: derivePrivateActor(identity, msg),
  });
  return result?.text;
}

beforeEach(async () => {
  db = createTestDb();
  sessions = new SessionRepository(db as never);
  const addUser = 'INSERT INTO users (id, tenant_id, name, role) VALUES (?, ?, ?, ?)';
  await db.run(addUser, [OWNER.id, TENANT, 'Owner', OWNER.role]);
  await db.run(addUser, [ADMIN.id, TENANT, 'Admin', ADMIN.role]);
  await sessions.create({ id: 'owner-dm', tenantId: TENANT, userId: OWNER.id, channel: 'telegram', chatId: 'telegram:111' });
  await sessions.create({ id: 'admin-web', tenantId: TENANT, userId: ADMIN.id, channel: 'web', chatId: 'web:admin-secret' });
  await sessions.create({ id: 'group', tenantId: TENANT, channel: 'telegram', chatId: 'telegram:-100222' });
  await db.run('UPDATE sessions SET turns = 1', []);
});

afterEach(() => db.close());

describe('/sessions caller verification', () => {
  it('lists only the linked account\'s own sessions in a private chat', async () => {
    const session = (await sessions.getById('owner-dm'))!;

    const text = await runSessions({ userId: OWNER.id, user: OWNER }, inbound('telegram', 'telegram:111', '111'), session);

    expect(text).toContain('**Your Sessions** (1)');
    expect(text).not.toContain('admin-secret');
  });

  it('lists only an admin\'s own sessions in a private chat', async () => {
    const session = (await sessions.getById('admin-web'))!;

    const text = await runSessions({ userId: ADMIN.id, user: ADMIN }, inbound('web', 'web:admin-secret', ADMIN.id), session);

    expect(text).toContain('**Your Sessions** (1)\n- Web · ');
  });

  it('leaves out sessions with no turns', async () => {
    await sessions.create({ id: 'owner-empty', tenantId: TENANT, userId: OWNER.id, channel: 'web', chatId: 'web:owner-empty' });
    const session = (await sessions.getById('owner-dm'))!;

    const text = await runSessions({ userId: OWNER.id, user: OWNER }, inbound('telegram', 'telegram:111', '111'), session);

    expect(text).toContain('**Your Sessions** (1)\n- Telegram · ');
  });

  it('lists at most twenty sessions', async () => {
    const ids = Array.from({ length: 25 }, (_, n) => `owner-extra-${n}`);
    await Promise.all(ids.map((id) => sessions.create({ id, tenantId: TENANT, userId: OWNER.id, channel: 'web', chatId: `web:${id}` })));
    await db.run('UPDATE sessions SET turns = 1', []);
    const session = (await sessions.getById('owner-dm'))!;

    const text = await runSessions({ userId: OWNER.id, user: OWNER }, inbound('telegram', 'telegram:111', '111'), session);

    expect(text).toContain('**Your Sessions** (20)');
  });

  it('titles each session with the start of its first message', async () => {
    const messages = new MessageRepository(db as never);
    await messages.create({ sessionId: 'owner-dm', tenantId: TENANT, role: 'user', content: 'plan my trip to Kyoto' });
    const session = (await sessions.getById('owner-dm'))!;

    const text = await runSessions({ userId: OWNER.id, user: OWNER }, inbound('telegram', 'telegram:111', '111'), session);

    expect(text).toContain('- Telegram · ');
    expect(text).toContain('"plan my trip to Kyoto" (1 turn)');
  });

  it('does not resolve a messaging sender id that happens to equal an account id', async () => {
    const account = await resolveTurnAccount(db as never, TENANT, { channel: 'telegram', userId: ADMIN.id });

    expect(account).toBeUndefined();
  });

  it('refuses an unlinked sender whose id collides with an account', async () => {
    const session = (await sessions.getById('owner-dm'))!;
    const anonymous = { id: 'anonymous', role: 'user' };

    const text = await runSessions({ user: anonymous }, inbound('telegram', `telegram:${ADMIN.id}`, ADMIN.id), session);

    expect(text).toBe(DENIED);
  });

  it('never treats a stale session owner as the caller', async () => {
    const session = (await sessions.getById('owner-dm'))!;

    const text = await runSessions({ user: { id: 'anonymous', role: 'user' } }, inbound('telegram', 'telegram:111', '111'), session);

    expect(text).toBe(DENIED);
  });

  it('refuses a linked admin in a group chat', async () => {
    const session = (await sessions.getById('group'))!;

    const text = await runSessions({ user: ADMIN }, inbound('telegram', 'telegram:-100222', '999'), session);

    expect(text).toBe(DENIED);
  });

  it('refuses a group chat even when the runner supplied an owner', async () => {
    const session = (await sessions.getById('group'))!;

    const text = await runSessions({ userId: ADMIN.id, user: ADMIN }, inbound('telegram', 'telegram:-100222', '999'), session);

    expect(text).toBe(DENIED);
  });

  it('refuses the system principal on a scheduled channel', async () => {
    const session = (await sessions.getById('admin-web'))!;
    const system = { id: 'system', role: 'admin' };

    const text = await runSessions({ userId: 'system', user: system }, inbound('cron', 'cron:job', 'system'), session);

    expect(text).toBe(DENIED);
  });

  it('refuses when no actor is supplied', async () => {
    const session = (await sessions.getById('admin-web'))!;

    const result = await handleSlashCommand('/sessions', '', { db: db as never, config, session, tenantId: TENANT, userId: ADMIN.id });

    expect(result?.text).toBe(DENIED);
  });
});

describe('derivePrivateActor', () => {
  it('returns the account id and role for a private web chat', () => {
    const actor = derivePrivateActor({ userId: ADMIN.id, user: ADMIN }, inbound('web', 'web:admin-secret', ADMIN.id));

    expect(actor).toEqual({ id: ADMIN.id, role: 'admin' });
  });

  it('refuses a chat marked as a group', () => {
    const msg = { ...inbound('whatsapp', '6500000@s.whatsapp.net', '6500000'), chatType: 'group' as const };

    const actor = derivePrivateActor({ userId: OWNER.id, user: OWNER }, msg);

    expect(actor).toBeNull();
  });

  it('refuses a principal that does not match the chat owner', () => {
    const actor = derivePrivateActor({ userId: OWNER.id, user: ADMIN }, inbound('web', 'web:x', OWNER.id));

    expect(actor).toBeNull();
  });
});
