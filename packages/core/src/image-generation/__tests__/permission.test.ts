/**
 * image_generate must be a power-user tool on existing installs too: with no
 * rule, the user role would get it by default (tool-platform/permissions.ts).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkToolPermission } from '@agw/tool-platform';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { ToolPermissionRepository } from '../../db/repositories/tool-permission.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION = path.join(__dirname, '..', '..', 'db', 'migrations', 'sqlite', '018_image_generate_permission.sql');

let db: TestDb;
let repo: ToolPermissionRepository;

function check(role: string, elevated: boolean) {
  return checkToolPermission('image_generate', role, 'test-tenant', elevated, (t, r, n) => repo.checkPermission(t, r, n));
}

beforeEach(async () => {
  db = createTestDb();
  // createTestDb inserts the tenant after migrations; re-run 018 as an upgrade of an existing install.
  await db.run(fs.readFileSync(MIGRATION, 'utf8'));
  repo = new ToolPermissionRepository(db as never);
});

afterEach(() => { db.close(); });

describe('image_generate permission (migration 018)', () => {
  it('denies a regular user without the Power User flag', async () => {
    expect(await check('user', false)).toBe('deny');
  });

  it('allows a regular user with the Power User flag', async () => {
    expect(await check('user', true)).toBe('allow');
  });

  it('allows an admin', async () => {
    expect(await check('admin', false)).toBe('allow');
  });

  it('is idempotent when applied twice', async () => {
    await db.run(fs.readFileSync(MIGRATION, 'utf8'));
    const rows = await db.query('SELECT id FROM tool_permissions WHERE tool_pattern = ? AND role = ?', ['image_generate', 'user']);
    expect(rows).toHaveLength(1);
  });
});
