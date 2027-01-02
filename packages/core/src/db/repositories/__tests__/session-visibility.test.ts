import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SessionRepository, type SessionActor } from '../session.js';
import { createTestDb, type TestDb } from '../../__tests__/test-db.js';

const TENANT = 'test-tenant';
const OTHER_TENANT = 'other-tenant';
const OWNER: SessionActor = { id: 'user-owner', role: 'user' };
const ADMIN: SessionActor = { id: 'user-admin', role: 'admin' };

let db: TestDb;
let repo: SessionRepository;

async function addUser(id: string, tenantId: string, role: string, elevated = 0): Promise<void> {
  await db.run('INSERT INTO users (id, tenant_id, name, role, elevated) VALUES (?, ?, ?, ?, ?)', [id, tenantId, id, role, elevated]);
}

async function addSession(id: string, opts: { userId?: string; channel?: string; tenantId?: string; at: string }): Promise<void> {
  await repo.create({ id, tenantId: opts.tenantId ?? TENANT, userId: opts.userId, channel: opts.channel ?? 'web', chatId: `chat-${id}` });
  await db.run('UPDATE sessions SET updated_at = ? WHERE id = ?', [opts.at, id]);
}

const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();

beforeEach(async () => {
  db = createTestDb();
  repo = new SessionRepository(db as never);
  await db.run("INSERT INTO tenants (id, name, slug) VALUES (?, 'Other', 'other')", [OTHER_TENANT]);
  await addUser(OWNER.id, TENANT, 'user');
  await addUser(ADMIN.id, TENANT, 'admin');
  await addUser('user-peer', TENANT, 'user');
  await addUser('user-elevated', TENANT, 'user', 1);
  await addUser('user-foreign', OTHER_TENANT, 'admin');
});

afterEach(() => db.close());

describe('SessionRepository.listVisible', () => {
  it('applies the owner filter before the limit', async () => {
    await addSession('own-old', { userId: OWNER.id, at: '2027-01-01T00:00:00.000Z' });
    await addSession('peer-new', { userId: 'user-peer', at: '2027-01-02T00:00:00.000Z' });
    await addSession('ownerless-new', { at: '2027-01-03T00:00:00.000Z' });

    const rows = await repo.listVisible(TENANT, OWNER, 1);

    expect(ids(rows)).toEqual(['own-old']);
  });

  it('shows an admin every tenant session, ownerless ones included', async () => {
    await addSession('own', { userId: OWNER.id, at: '2027-01-01T00:00:00.000Z' });
    await addSession('ownerless', { at: '2027-01-02T00:00:00.000Z' });

    const rows = await repo.listVisible(TENANT, ADMIN);

    expect(ids(rows)).toEqual(['own', 'ownerless']);
  });

  it('excludes sessions of another tenant even for an admin', async () => {
    await addSession('mine', { userId: ADMIN.id, at: '2027-01-01T00:00:00.000Z' });
    await addSession('foreign', { userId: 'user-foreign', tenantId: OTHER_TENANT, at: '2027-01-02T00:00:00.000Z' });

    const rows = await repo.listVisible(TENANT, ADMIN);

    expect(ids(rows)).toEqual(['mine']);
  });

  it.each([
    { role: 'admin', actor: ADMIN, channel: 'internal' },
    { role: 'admin', actor: ADMIN, channel: 'cron' },
    { role: 'user', actor: OWNER, channel: 'internal' },
    { role: 'user', actor: OWNER, channel: 'cron' },
  ])('hides $channel sessions from a $role', async ({ actor, channel }) => {
    await addSession('hidden', { userId: actor.id, channel, at: '2027-01-01T00:00:00.000Z' });

    const rows = await repo.listVisible(TENANT, actor);

    expect(rows).toEqual([]);
  });

  it('gives an elevated non-admin only their own sessions', async () => {
    const elevated = { id: 'user-elevated', role: 'user', elevated: true };
    await addSession('elevated-own', { userId: elevated.id, at: '2027-01-01T00:00:00.000Z' });
    await addSession('peer', { userId: 'user-peer', at: '2027-01-02T00:00:00.000Z' });
    await addSession('ownerless', { at: '2027-01-03T00:00:00.000Z' });

    const rows = await repo.listVisible(TENANT, elevated);

    expect(ids(rows)).toEqual(['elevated-own']);
  });

  it.each([
    ['no actor', undefined],
    ['a null actor', null],
    ['an empty id', { id: '', role: 'admin' }],
    ['an empty role', { id: ADMIN.id, role: '' }],
  ])('returns nothing for %s', async (_label, actor) => {
    await addSession('ownerless', { at: '2027-01-01T00:00:00.000Z' });

    const rows = await repo.listVisible(TENANT, actor);

    expect(rows).toEqual([]);
  });
});
