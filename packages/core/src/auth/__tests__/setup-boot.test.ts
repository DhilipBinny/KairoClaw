import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { SQLiteAdapter } from '../../db/index.js';
import { seedDatabase } from '../../db/seed.js';
import { issueBootSetupToken } from '../setup-boot.js';
import { redeemSetupToken } from '../setup.js';
import { AuditService } from '../../security/audit.js';
import { hashApiKey } from '../keys.js';
import { countRows, createMigratedDb, defaultTenantId, newApiKey } from './setup-db.js';

let db: SQLiteAdapter;
let tenantId: string;
const log = { warn: vi.fn() };

beforeEach(async () => {
  db = await createMigratedDb();
  await seedDatabase(db, {});
  tenantId = await defaultTenantId(db);
  log.warn.mockReset();
});

afterEach(() => db.close());

function extractToken(banner: string): string {
  const match = banner.match(/agw_setup_[A-Za-z0-9_-]{43}/);
  if (!match) throw new Error('no token in banner');
  return match[0];
}

describe('issueBootSetupToken', () => {
  it('shows a working token once through the console writer, never through the logger', async () => {
    const write = vi.fn();

    const show = await issueBootSetupToken({ db, tenantId, log, firstRun: true, write });
    show?.('http://localhost:18181/setup');

    expect(write).toHaveBeenCalledTimes(1);
    const banner = write.mock.calls[0][0] as string;
    expect(banner).toContain('http://localhost:18181/setup');
    expect(log.warn).not.toHaveBeenCalled();
    const result = await redeemSetupToken(db, { tenantId, token: extractToken(banner), name: 'Owner', apiKey: newApiKey() });
    expect(result.ok).toBe(true);
  });

  it('records issuance in the audit log without the token', async () => {
    const write = vi.fn();
    const show = await issueBootSetupToken({ db, tenantId, auditService: new AuditService(db), log, firstRun: true, write });
    show?.('http://localhost/setup');

    const rows = await db.query<{ action: string; details: string }>('SELECT action, details FROM audit_log');

    expect(rows.map(r => r.action)).toEqual(['setup.token_issued']);
    expect(rows[0].details).not.toContain(extractToken(write.mock.calls[0][0] as string));
  });

  it('records a later boot as a rotation', async () => {
    await issueBootSetupToken({ db, tenantId, auditService: new AuditService(db), log, firstRun: false, write: vi.fn() });

    const rows = await db.query<{ action: string }>('SELECT action FROM audit_log');

    expect(rows.map(r => r.action)).toEqual(['setup.token_rotated']);
  });

  it('shows nothing once setup is complete', async () => {
    const show = await issueBootSetupToken({ db, tenantId, log, firstRun: true, write: vi.fn() });
    expect(show).toBeDefined();
    await db.run('DELETE FROM setup_tokens');

    expect(await issueBootSetupToken({ db, tenantId, log, firstRun: false, write: vi.fn() })).toBeUndefined();
  });

  it('warns and stays closed when setup is pending alongside users', async () => {
    await db.run('INSERT INTO users (id, tenant_id, name, role, api_key_hash) VALUES (?, ?, ?, ?, ?)',
      ['u1', tenantId, 'Admin', 'admin', hashApiKey(newApiKey())]);

    const show = await issueBootSetupToken({ db, tenantId, log, firstRun: false, write: vi.fn() });

    expect(show).toBeUndefined();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(await countRows(db, 'setup_tokens')).toBe(1);
  });
});
