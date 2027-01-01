import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SQLiteAdapter, runMigrations } from '../../db/index.js';
import type { DatabaseAdapter } from '../../db/index.js';
import type { IssueResult } from '../setup.js';

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'db', 'migrations');

/** A real, fully migrated SQLite database (real transactions); in memory by default. */
export async function createMigratedDb(file = ':memory:'): Promise<SQLiteAdapter> {
  const db = new SQLiteAdapter(file);
  await runMigrations(db, MIGRATIONS_DIR, 'sqlite');
  return db;
}

/** The token from an issue result, failing the test when none was issued. */
export function issuedToken(result: IssueResult): string {
  if (result.status !== 'issued') throw new Error(`expected a setup token, got ${result.status}`);
  return result.token;
}

export async function countRows(db: DatabaseAdapter, table: 'tenants' | 'users' | 'setup_tokens' | 'tool_permissions'): Promise<number> {
  const row = await db.get<{ count: number }>(`SELECT COUNT(*) as count FROM ${table}`);
  return Number(row?.count ?? 0);
}

export async function defaultTenantId(db: DatabaseAdapter): Promise<string> {
  const row = await db.get<{ id: string }>('SELECT id FROM tenants WHERE slug = ?', ['default']);
  if (!row) throw new Error('default tenant missing');
  return row.id;
}

/** A well-formed permanent API key, as the setup page generates it. */
export function newApiKey(): string {
  return 'agw_sk_' + crypto.randomBytes(32).toString('hex');
}

/** The same token with its last character changed to a definitely different one. */
export function tamperToken(token: string): string {
  const last = token.slice(-1);
  const replacement = last === 'A' ? 'B' : 'A';
  return token.slice(0, -1) + replacement;
}
