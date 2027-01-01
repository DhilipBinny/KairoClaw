import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { SQLiteAdapter } from '../../db/index.js';
import { seedDatabase } from '../../db/seed.js';
import { findUserByApiKey, hashApiKey } from '../keys.js';
import { getSetupStatus, hashSetupToken, issueSetupToken, redeemSetupToken } from '../setup.js';
import { SETUP_TOKEN_PREFIX, SETUP_TOKEN_TTL_MS } from '../../constants.js';
import { countRows, createMigratedDb, defaultTenantId, issuedToken, newApiKey } from './setup-db.js';

let db: SQLiteAdapter;
let tenantId: string;

const NOW = new Date('2027-01-02T10:00:00.000Z');

async function issue(now: Date = NOW): Promise<string> {
  return issuedToken(await issueSetupToken(db, tenantId, now));
}

function redeem(token: string, apiKey: string = newApiKey(), now: Date = NOW) {
  return redeemSetupToken(db, { tenantId, token, name: 'Owner', apiKey, now });
}

beforeEach(async () => {
  db = await createMigratedDb();
  await seedDatabase(db, {});
  tenantId = await defaultTenantId(db);
});

afterEach(() => db.close());

describe('fresh seed', () => {
  it('creates the tenant and permissions with no admin and one pending setup row', async () => {
    expect(await countRows(db, 'tenants')).toBe(1);
    expect(await countRows(db, 'tool_permissions')).toBeGreaterThan(0);
    expect(await countRows(db, 'users')).toBe(0);
    expect(await countRows(db, 'setup_tokens')).toBe(1);
  });

  it('leaves a pending row that no token can redeem before the boot issues one', async () => {
    const result = await redeem(SETUP_TOKEN_PREFIX + 'guess');

    expect(result).toEqual({ ok: false, reason: 'token_mismatch' });
  });

  it('does not seed again once a tenant exists', async () => {
    const again = await seedDatabase(db, {});

    expect(again).toEqual({ isFirstRun: false });
    expect(await countRows(db, 'tenants')).toBe(1);
  });
});

describe('issueSetupToken', () => {
  it('returns a prefixed token and stores only its SHA-256 digest', async () => {
    const token = await issue();

    const row = await db.get<{ token_hash: string; expires_at: string }>('SELECT token_hash, expires_at FROM setup_tokens');
    expect(token.startsWith(SETUP_TOKEN_PREFIX)).toBe(true);
    expect(token).toHaveLength(SETUP_TOKEN_PREFIX.length + 43);
    expect(row).toEqual({
      token_hash: crypto.createHash('sha256').update(token).digest('hex'),
      expires_at: new Date(NOW.getTime() + SETUP_TOKEN_TTL_MS).toISOString(),
    });
  });

  it('fails closed when a pending row sits next to existing users', async () => {
    await db.run('INSERT INTO users (id, tenant_id, name, role, api_key_hash) VALUES (?, ?, ?, ?, ?)',
      ['u1', tenantId, 'Admin', 'admin', hashApiKey(newApiKey())]);

    expect(await issueSetupToken(db, tenantId, NOW)).toEqual({ status: 'inconsistent' });
    expect(await getSetupStatus(db, NOW)).toEqual({ pending: false, expired: false });
  });
});

describe('redeemSetupToken', () => {
  it('creates exactly one admin whose key authenticates and removes the pending row', async () => {
    const token = await issue();
    const apiKey = newApiKey();

    const result = await redeem(token, apiKey);

    expect(result.ok).toBe(true);
    const user = await findUserByApiKey<{ id: string; role: string; tenant_id: string; active: number }>(db, apiKey);
    expect(user).toMatchObject({ role: 'admin', tenant_id: tenantId, active: 1 });
    expect(await countRows(db, 'users')).toBe(1);
    expect(await countRows(db, 'setup_tokens')).toBe(0);
  });

  it('lets exactly one of many simultaneous redemptions win, without transaction errors', async () => {
    const token = await issue();

    const results = await Promise.all(Array.from({ length: 8 }, () => redeem(token)));

    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect(await countRows(db, 'users')).toBe(1);
  });

  it('rolls back the consumed token when the admin insert fails', async () => {
    const token = await issue();
    const failingDb = Object.create(db) as SQLiteAdapter;
    failingDb.run = async (sql: string, params?: unknown[]) => {
      if (sql.startsWith('INSERT INTO users')) throw new Error('disk full');
      return db.run(sql, params);
    };

    await expect(redeemSetupToken(failingDb, { tenantId, token, name: 'Owner', apiKey: newApiKey(), now: NOW }))
      .rejects.toThrow('disk full');

    expect(await countRows(db, 'setup_tokens')).toBe(1);
    expect((await redeem(token)).ok).toBe(true);
  });

  it('rejects the token at the exact expiry instant', async () => {
    const token = await issue();
    const expiry = new Date(NOW.getTime() + SETUP_TOKEN_TTL_MS);

    expect(await redeem(token, newApiKey(), expiry)).toEqual({ ok: false, reason: 'expired' });
  });

  it('accepts the token one millisecond before expiry', async () => {
    const token = await issue();
    const justBefore = new Date(NOW.getTime() + SETUP_TOKEN_TTL_MS - 1);

    expect((await redeem(token, newApiKey(), justBefore)).ok).toBe(true);
  });

  it('invalidates the previous token when a restart issues a new one', async () => {
    const first = await issue();
    const second = await issue();

    expect(await redeem(first)).toEqual({ ok: false, reason: 'token_mismatch' });
    expect((await redeem(second)).ok).toBe(true);
  });

  it('keeps a consumed token unusable after a restart', async () => {
    const token = await issue();
    await redeem(token);

    expect(await issueSetupToken(db, tenantId, NOW)).toEqual({ status: 'none' });
    expect(await redeem(token)).toEqual({ ok: false, reason: 'users_exist' });
    expect(await countRows(db, 'users')).toBe(1);
  });

  it('refuses a valid token while any user already exists', async () => {
    const token = await issue();
    await db.run('INSERT INTO users (id, tenant_id, name, role, api_key_hash) VALUES (?, ?, ?, ?, ?)',
      ['u1', tenantId, 'Admin', 'user', hashApiKey(newApiKey())]);

    expect(await redeem(token)).toEqual({ ok: false, reason: 'users_exist' });
    expect(await countRows(db, 'users')).toBe(1);
  });

  it('never redeems a token for a different tenant', async () => {
    const token = await issue();

    const result = await redeemSetupToken(db, { tenantId: 'other', token, name: 'X', apiKey: newApiKey(), now: NOW });

    expect(result.ok).toBe(false);
    expect(await countRows(db, 'users')).toBe(0);
  });
});

describe('getSetupStatus', () => {
  it('reports pending while the token is valid', async () => {
    await issue();

    expect(await getSetupStatus(db, NOW)).toEqual({ pending: true, expired: false });
  });

  it('reports expired once the token lifetime has passed', async () => {
    await issue();

    expect(await getSetupStatus(db, new Date(NOW.getTime() + SETUP_TOKEN_TTL_MS))).toEqual({ pending: true, expired: true });
  });

  it('reports nothing pending after redemption', async () => {
    await redeem(await issue());

    expect(await getSetupStatus(db, NOW)).toEqual({ pending: false, expired: false });
  });
});

describe('existing installations', () => {
  let existing: SQLiteAdapter;

  beforeEach(async () => {
    existing = await createMigratedDb();
    await existing.run('INSERT INTO tenants (id, name, slug) VALUES (?, ?, ?)', ['t1', 'Default', 'default']);
  });

  afterEach(() => existing.close());

  it('never opens setup for a one-admin, zero-session installation', async () => {
    await existing.run('INSERT INTO users (id, tenant_id, name, role, api_key_hash) VALUES (?, ?, ?, ?, ?)',
      ['u1', 't1', 'Admin', 'admin', hashApiKey(newApiKey())]);

    expect(await seedDatabase(existing, {})).toEqual({ isFirstRun: false });
    expect(await issueSetupToken(existing, 't1', NOW)).toEqual({ status: 'none' });
    expect(await getSetupStatus(existing, NOW)).toEqual({ pending: false, expired: false });
  });

  it('never opens setup when every account is disabled or removed', async () => {
    await existing.run('INSERT INTO users (id, tenant_id, name, role, api_key_hash, active) VALUES (?, ?, ?, ?, ?, 0)',
      ['u1', 't1', 'Admin', 'admin', hashApiKey(newApiKey())]);
    await existing.run('DELETE FROM users');

    expect(await issueSetupToken(existing, 't1', NOW)).toEqual({ status: 'none' });
    expect(await getSetupStatus(existing, NOW)).toEqual({ pending: false, expired: false });
  });
});

describe('legacy AGW_ADMIN_KEY bootstrap', () => {
  let legacy: SQLiteAdapter;
  let dir: string;

  beforeEach(async () => {
    legacy = await createMigratedDb();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agw-setup-'));
  });

  afterEach(() => {
    legacy.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('creates the admin from AGW_ADMIN_KEY and leaves no setup pending', async () => {
    const key = newApiKey();

    const result = await seedDatabase(legacy, { AGW_ADMIN_KEY: key });

    expect(result).toMatchObject({ isFirstRun: true, legacyAdminKey: true });
    expect(await findUserByApiKey(legacy, key)).toMatchObject({ role: 'admin' });
    expect(await countRows(legacy, 'setup_tokens')).toBe(0);
  });

  it('prefers AGW_ADMIN_KEY_FILE over the plain variable', async () => {
    const fileKey = newApiKey();
    const file = path.join(dir, 'admin-key');
    fs.writeFileSync(file, fileKey + '\n');

    await seedDatabase(legacy, { AGW_ADMIN_KEY: newApiKey(), AGW_ADMIN_KEY_FILE: file });

    expect(await findUserByApiKey(legacy, fileKey)).toMatchObject({ role: 'admin' });
    expect(await countRows(legacy, 'users')).toBe(1);
  });

  it('keeps setup pending when the variable only appears after seeding', async () => {
    await seedDatabase(legacy, {});

    await seedDatabase(legacy, { AGW_ADMIN_KEY: newApiKey() });

    expect(await countRows(legacy, 'users')).toBe(0);
    expect(await countRows(legacy, 'setup_tokens')).toBe(1);
  });
});

describe('hashSetupToken', () => {
  it('is a plain SHA-256 digest, independent of the API-key pepper', () => {
    expect(hashSetupToken('agw_setup_x')).toBe(crypto.createHash('sha256').update('agw_setup_x').digest('hex'));
  });
});
