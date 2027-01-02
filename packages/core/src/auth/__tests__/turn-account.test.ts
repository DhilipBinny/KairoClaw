import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { resolveTurnAccount } from '../turn-account.js';

const TENANT = 'test-tenant';
const OTHER_TENANT = 'other-tenant';
const LINKED = 'user-linked';
const FOREIGN = 'user-foreign';
const INACTIVE = 'user-inactive';

let db: TestDb;

beforeEach(async () => {
  db = createTestDb();
  await db.run("INSERT INTO tenants (id, name, slug) VALUES (?, 'Other', 'other')", [OTHER_TENANT]);
  const addUser = 'INSERT INTO users (id, tenant_id, name, role, active) VALUES (?, ?, ?, ?, ?)';
  await db.run(addUser, [LINKED, TENANT, 'Linked', 'user', 1]);
  await db.run(addUser, [FOREIGN, OTHER_TENANT, 'Foreign', 'admin', 1]);
  await db.run(addUser, [INACTIVE, TENANT, 'Inactive', 'user', 0]);
  await db.run(
    'INSERT INTO sender_links (tenant_id, channel_type, sender_id, user_id, linked_at) VALUES (?, ?, ?, ?, ?)',
    [TENANT, 'telegram', '111', LINKED, '2027-01-01T00:00:00.000Z'],
  );
});

afterEach(() => db.close());

describe('resolveTurnAccount', () => {
  it('resolves a messaging sender through its sender link', async () => {
    const account = await resolveTurnAccount(db as never, TENANT, { channel: 'telegram', userId: '111' });

    expect(account?.id).toBe(LINKED);
  });

  it('ignores a messaging sender id equal to an account id', async () => {
    const account = await resolveTurnAccount(db as never, TENANT, { channel: 'whatsapp', userId: LINKED });

    expect(account).toBeUndefined();
  });

  it('resolves a trusted web account id directly', async () => {
    const account = await resolveTurnAccount(db as never, TENANT, { channel: 'web', userId: LINKED });

    expect(account?.id).toBe(LINKED);
  });

  it('resolves the owner of a user-owned scheduled job directly', async () => {
    const account = await resolveTurnAccount(db as never, TENANT, { channel: 'internal', userId: LINKED });

    expect(account?.id).toBe(LINKED);
  });

  it('does not resolve an account from another tenant', async () => {
    const account = await resolveTurnAccount(db as never, TENANT, { channel: 'api', userId: FOREIGN });

    expect(account).toBeUndefined();
  });

  it('does not resolve an inactive account', async () => {
    const account = await resolveTurnAccount(db as never, TENANT, { channel: 'web', userId: INACTIVE });

    expect(account).toBeUndefined();
  });

  it('returns nothing without a user id', async () => {
    const account = await resolveTurnAccount(db as never, TENANT, { channel: 'web' });

    expect(account).toBeUndefined();
  });
});
