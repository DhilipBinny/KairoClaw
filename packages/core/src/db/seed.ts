import type { DatabaseAdapter } from './index.js';
import crypto from 'node:crypto';
import { hashApiKey } from '../auth/keys.js';
import { createPendingSetup } from '../auth/setup.js';
import { ADMIN_KEY_ENV, readBootstrapEnv } from '../config/bootstrap-env.js';

export interface SeedResult {
  /** The database was empty and has just been seeded. */
  isFirstRun: boolean;
  /** Set on first run: the default tenant that was created. */
  tenantId?: string;
  /** The first admin was created from the deprecated AGW_ADMIN_KEY / _FILE. */
  legacyAdminKey?: boolean;
}

const DEFAULT_PERMISSIONS = [
  { role: 'admin', pattern: '*', permission: 'allow' },
  { role: 'user', pattern: 'read_file', permission: 'allow' },
  { role: 'user', pattern: 'list_directory', permission: 'allow' },
  { role: 'user', pattern: 'web_fetch', permission: 'allow' },
  { role: 'user', pattern: 'web_search', permission: 'allow' },
  { role: 'user', pattern: 'inspect_image', permission: 'allow' },
  { role: 'user', pattern: 'memory_*', permission: 'allow' },
  { role: 'user', pattern: 'mcp__*', permission: 'allow' },
  { role: 'user', pattern: 'write_file', permission: 'power_user' },
  { role: 'user', pattern: 'exec', permission: 'power_user' },
  { role: 'user', pattern: 'manage_cron', permission: 'power_user' },
  { role: 'user', pattern: 'browse', permission: 'power_user' },
  { role: 'user', pattern: 'image_generate', permission: 'power_user' },
  { role: 'user', pattern: 'sandbox_exec', permission: 'allow' },
  { role: 'user', pattern: 'sandbox_read_file', permission: 'allow' },
  { role: 'user', pattern: 'sandbox_write_file', permission: 'allow' },
  { role: 'user', pattern: 'sandbox_list_files', permission: 'allow' },
  { role: 'user', pattern: 'edit_file', permission: 'allow' },
  { role: 'viewer', pattern: 'read_file', permission: 'allow' },
  { role: 'viewer', pattern: 'list_directory', permission: 'allow' },
  { role: 'viewer', pattern: 'web_search', permission: 'allow' },
  { role: 'viewer', pattern: '*', permission: 'deny' },
];

/**
 * Seed an empty database with the default tenant and its tool permissions.
 * Runs only when no tenant exists.
 *
 * The first administrator is normally created later, by redeeming the one-time
 * setup token (see auth/setup.ts); seeding leaves a pending setup row for it.
 * When the deprecated AGW_ADMIN_KEY / AGW_ADMIN_KEY_FILE is set, the admin is
 * created from that key instead and no setup is left pending.
 */
export async function seedDatabase(db: DatabaseAdapter, env: NodeJS.ProcessEnv = process.env): Promise<SeedResult> {
  const existing = await db.get<{ count: number | string }>('SELECT COUNT(*) as count FROM tenants');
  if (existing && Number(existing.count) > 0) {
    return { isFirstRun: false };
  }

  const tenantId = crypto.randomUUID();
  const chosenKey = readBootstrapEnv(ADMIN_KEY_ENV, env);

  await db.transaction(async () => {
    await db.run(
      'INSERT INTO tenants (id, name, slug, plan) VALUES (?, ?, ?, ?)',
      [tenantId, 'Default', 'default', 'community'],
    );
    for (const p of DEFAULT_PERMISSIONS) {
      await db.run(
        'INSERT INTO tool_permissions (tenant_id, role, tool_pattern, permission) VALUES (?, ?, ?, ?)',
        [tenantId, p.role, p.pattern, p.permission],
      );
    }
    if (chosenKey) {
      await db.run(
        'INSERT INTO users (id, tenant_id, name, role, api_key_hash) VALUES (?, ?, ?, ?, ?)',
        [crypto.randomUUID(), tenantId, 'Admin', 'admin', hashApiKey(chosenKey)],
      );
    } else {
      await createPendingSetup(db, tenantId);
    }
  });

  return { isFirstRun: true, tenantId, legacyAdminKey: !!chosenKey };
}
