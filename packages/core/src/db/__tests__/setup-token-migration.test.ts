import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { SQLiteAdapter } from '../index.js';
import { autoMigrateSqliteToPg } from '../migrate-to-pg.js';
import { seedDatabase } from '../seed.js';
import { issueSetupToken, redeemSetupToken } from '../../auth/setup.js';
import { createMigratedDb, defaultTenantId, issuedToken, newApiKey } from '../../auth/__tests__/setup-db.js';

// autoMigrateSqliteToPg copies rows through the DatabaseAdapter interface, so a
// second migrated SQLite database stands in for the PostgreSQL target here.
let stateDir: string;
let target: SQLiteAdapter;
const savedUrl = process.env.AGW_DATABASE_URL;

beforeEach(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agw-setup-mig-'));
  target = await createMigratedDb();
  process.env.AGW_DATABASE_URL = 'postgres://unused';
});

afterEach(() => {
  target.close();
  fs.rmSync(stateDir, { recursive: true, force: true });
  if (savedUrl === undefined) delete process.env.AGW_DATABASE_URL;
  else process.env.AGW_DATABASE_URL = savedUrl;
});

async function pendingSqliteInstall(): Promise<string> {
  const source = await createMigratedDb(path.join(stateDir, 'gateway.db'));
  await seedDatabase(source, {});
  const token = issuedToken(await issueSetupToken(source, await defaultTenantId(source)));
  source.close();
  return token;
}

describe('SQLite to PostgreSQL migration of pending setup', () => {
  it('copies the pending setup row', async () => {
    await pendingSqliteInstall();

    const result = await autoMigrateSqliteToPg(target, stateDir);

    expect(result.tables.setup_tokens).toBe(1);
  });

  it('accepts only the token rotated at the next boot', async () => {
    const oldToken = await pendingSqliteInstall();
    await autoMigrateSqliteToPg(target, stateDir);
    const tenantId = await defaultTenantId(target);

    const newToken = issuedToken(await issueSetupToken(target, tenantId));

    expect((await redeemSetupToken(target, { tenantId, token: oldToken, name: 'A', apiKey: newApiKey() })).ok).toBe(false);
    expect((await redeemSetupToken(target, { tenantId, token: newToken, name: 'A', apiKey: newApiKey() })).ok).toBe(true);
  });
});
