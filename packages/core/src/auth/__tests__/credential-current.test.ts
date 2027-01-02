/**
 * A queued request's credential is checked again when it runs.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { isCredentialCurrent } from '../keys.js';

let db: TestDb;
const USER = { id: 'u1', tenantId: 'test-tenant', credentialHash: 'hash-1' };

beforeEach(async () => {
  db = createTestDb();
  await db.run(`INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES ('u1', 'test-tenant', 'u', 'user', 'hash-1', 1, 0)`);
});

afterEach(() => db.close?.());

describe('isCredentialCurrent', () => {
  it('holds for an active account whose key is unchanged', async () => {
    expect(await isCredentialCurrent(db as never, USER)).toBe(true);
  });

  it('fails once the account is deactivated', async () => {
    await db.run('UPDATE users SET active = 0 WHERE id = ?', ['u1']);

    expect(await isCredentialCurrent(db as never, USER)).toBe(false);
  });

  it('fails once the key is replaced', async () => {
    await db.run('UPDATE users SET api_key_hash = ? WHERE id = ?', ['hash-2', 'u1']);

    expect(await isCredentialCurrent(db as never, USER)).toBe(false);
  });

  it('fails for a request checked against another tenant', async () => {
    expect(await isCredentialCurrent(db as never, { ...USER, tenantId: 'other' })).toBe(false);
  });

  it('fails when the request carried no credential', async () => {
    expect(await isCredentialCurrent(db as never, { id: 'u1', tenantId: 'test-tenant' })).toBe(false);
  });
});
