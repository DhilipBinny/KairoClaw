/**
 * The startup scope migration must only follow this tenant's links to active
 * accounts, and must never move inbound files out of the scope they were saved in.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrateScopesToUserUUID } from '@agw/memory-engine';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';

const TENANT = 'test-tenant';
const OTHER_TENANT = 'other-tenant';
const SENDER_SCOPE = 'telegram:111';

let db: TestDb;
let workspace: string;
let outside: string;

async function addAccount(id: string, tenant: string, active = 1): Promise<void> {
  await db.run('INSERT INTO users (id, tenant_id, name, role, active) VALUES (?, ?, ?, ?, ?)', [id, tenant, id, 'user', active]);
}

async function link(tenant: string, account: string): Promise<void> {
  await db.run(
    'INSERT INTO sender_links (tenant_id, channel_type, sender_id, user_id, linked_at) VALUES (?, ?, ?, ?, ?)',
    [tenant, 'telegram', '111', account, 'now'],
  );
}

function scopePath(scope: string, ...rest: string[]): string {
  return path.join(workspace, 'scopes', scope, ...rest);
}

function restart() {
  return migrateScopesToUserUUID(workspace, db as never, TENANT);
}

beforeEach(async () => {
  db = createTestDb();
  await db.run(`INSERT INTO tenants (id, name, slug) VALUES (?, 'Other', 'other')`, [OTHER_TENANT]);
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agw-scope-migration-'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agw-scope-outside-'));
  fs.mkdirSync(path.join(outside, 'memory'));
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'sentinel');
  fs.writeFileSync(path.join(outside, 'memory', 'PROFILE.md'), 'sentinel profile');
  fs.mkdirSync(scopePath(SENDER_SCOPE, 'memory'), { recursive: true });
  fs.mkdirSync(scopePath(SENDER_SCOPE, 'media'), { recursive: true });
  fs.writeFileSync(scopePath(SENDER_SCOPE, 'memory', 'PROFILE.md'), 'likes tea');
  fs.writeFileSync(scopePath(SENDER_SCOPE, 'media', '1-aa.pdf'), 'private');
});

afterEach(() => {
  db.close();
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

/** Every file under the sentinel folder with its contents. */
function sentinelFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const rel of fs.readdirSync(outside, { recursive: true }) as string[]) {
    const full = path.join(outside, rel);
    if (fs.lstatSync(full).isFile()) files[rel] = fs.readFileSync(full, 'utf8');
  }
  return files;
}

const SENTINEL = { 'keep.txt': 'sentinel', [path.join('memory', 'PROFILE.md')]: 'sentinel profile' };

async function linkedAccount(): Promise<void> {
  await addAccount('acct-here', TENANT);
  await link(TENANT, 'acct-here');
}

describe('scope migration on restart', () => {
  it('ignores a link that exists only in another tenant', async () => {
    await addAccount('acct-foreign', OTHER_TENANT);
    await link(OTHER_TENANT, 'acct-foreign');

    await restart();

    expect([fs.existsSync(scopePath('acct-foreign')), fs.existsSync(scopePath(SENDER_SCOPE, 'media', '1-aa.pdf'))]).toEqual([false, true]);
  });

  it('follows only this tenant\'s link when two tenants link the same sender', async () => {
    await addAccount('acct-here', TENANT);
    await addAccount('acct-foreign', OTHER_TENANT);
    await link(TENANT, 'acct-here');
    await link(OTHER_TENANT, 'acct-foreign');

    await restart();

    expect([fs.existsSync(scopePath('acct-here', 'memory', 'PROFILE.md')), fs.existsSync(scopePath('acct-foreign'))]).toEqual([true, false]);
  });

  it('ignores a link to an inactive account', async () => {
    await addAccount('acct-off', TENANT, 0);
    await link(TENANT, 'acct-off');

    const result = await restart();

    expect([result.migrated, fs.existsSync(scopePath('acct-off'))]).toEqual([0, false]);
  });

  it('moves memory to the linked account but leaves inbound files in the sender scope', async () => {
    await addAccount('acct-here', TENANT);
    await link(TENANT, 'acct-here');

    await restart();

    expect([
      fs.readFileSync(scopePath('acct-here', 'memory', 'PROFILE.md'), 'utf8'),
      fs.existsSync(scopePath(SENDER_SCOPE, 'memory')),
      fs.readFileSync(scopePath(SENDER_SCOPE, 'media', '1-aa.pdf'), 'utf8'),
      fs.existsSync(scopePath('acct-here', 'media', '1-aa.pdf')),
    ]).toEqual(['likes tea', false, 'private', false]);
  });

  it('does nothing on a later restart once only inbound files remain', async () => {
    await addAccount('acct-here', TENANT);
    await link(TENANT, 'acct-here');
    await restart();

    const second = await restart();

    expect([second.migrated, second.skipped]).toEqual([0, 1]);
  });

  it('removes the sender scope when its media folder is empty', async () => {
    fs.rmSync(scopePath(SENDER_SCOPE, 'media', '1-aa.pdf'));
    await addAccount('acct-here', TENANT);
    await link(TENANT, 'acct-here');

    await restart();

    expect(fs.existsSync(scopePath(SENDER_SCOPE))).toBe(false);
  });
});

describe('scope migration with links in the workspace', () => {
  it('leaves everything alone when the old scope is a link', async () => {
    fs.rmSync(scopePath(SENDER_SCOPE), { recursive: true });
    fs.symlinkSync(outside, scopePath(SENDER_SCOPE));
    await linkedAccount();

    const results = [await restart(), await restart()];

    expect([results.map((r) => r.migrated), sentinelFiles(), fs.existsSync(scopePath('acct-here'))]).toEqual([[0, 0], SENTINEL, false]);
  });

  it('writes nothing through a destination scope that is a link', async () => {
    fs.symlinkSync(outside, scopePath('acct-here'));
    await linkedAccount();

    const results = [await restart(), await restart()];

    expect([results.map((r) => r.migrated), sentinelFiles(), fs.readFileSync(scopePath(SENDER_SCOPE, 'memory', 'PROFILE.md'), 'utf8')])
      .toEqual([[0, 0], SENTINEL, 'likes tea']);
  });

  it('refuses a scope with a nested link and deletes none of its entries', async () => {
    fs.symlinkSync(outside, scopePath(SENDER_SCOPE, 'memory', 'evil'));
    await linkedAccount();

    const results = [await restart(), await restart()];

    expect([
      results.map((r) => r.migrated),
      sentinelFiles(),
      fs.readFileSync(scopePath(SENDER_SCOPE, 'memory', 'PROFILE.md'), 'utf8'),
      fs.lstatSync(scopePath(SENDER_SCOPE, 'memory', 'evil')).isSymbolicLink(),
    ]).toEqual([[0, 0], SENTINEL, 'likes tea', true]);
  });

  it('never copies through a destination file that is a link', async () => {
    fs.mkdirSync(scopePath('acct-here', 'memory'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'memory', 'PROFILE.md'), scopePath('acct-here', 'memory', 'PROFILE.md'));
    await linkedAccount();

    const results = [await restart(), await restart()];

    expect([results.map((r) => r.migrated), sentinelFiles(), fs.readFileSync(scopePath(SENDER_SCOPE, 'memory', 'PROFILE.md'), 'utf8')])
      .toEqual([[0, 0], SENTINEL, 'likes tea']);
  });

  it('skips a scope whose source file is hard-linked to a backup', async () => {
    fs.linkSync(scopePath(SENDER_SCOPE, 'memory', 'PROFILE.md'), path.join(outside, 'backup.md'));
    await linkedAccount();

    const results = [await restart(), await restart()];

    expect([results.map((r) => r.migrated), fs.readFileSync(path.join(outside, 'backup.md'), 'utf8'), fs.existsSync(scopePath(SENDER_SCOPE, 'memory', 'PROFILE.md'))])
      .toEqual([[0, 0], 'likes tea', true]);
  });

  it('never writes into a destination file hard-linked to a backup', async () => {
    fs.mkdirSync(scopePath('acct-here', 'memory'), { recursive: true });
    fs.linkSync(path.join(outside, 'memory', 'PROFILE.md'), scopePath('acct-here', 'memory', 'PROFILE.md'));
    fs.utimesSync(scopePath('acct-here', 'memory', 'PROFILE.md'), 0, 0);
    await linkedAccount();

    const results = [await restart(), await restart()];

    expect([results.map((r) => r.migrated), sentinelFiles(), fs.existsSync(scopePath(SENDER_SCOPE, 'memory', 'PROFILE.md'))]).toEqual([[0, 0], SENTINEL, true]);
  });

  it('leaves the old scope media folder alone when it is a link', async () => {
    fs.rmSync(scopePath(SENDER_SCOPE, 'media'), { recursive: true });
    fs.symlinkSync(outside, scopePath(SENDER_SCOPE, 'media'));
    await linkedAccount();

    const results = [await restart(), await restart()];

    expect([results.map((r) => r.migrated), sentinelFiles(), fs.readFileSync(scopePath('acct-here', 'memory', 'PROFILE.md'), 'utf8')])
      .toEqual([[1, 0], SENTINEL, 'likes tea']);
  });

  it('does nothing when the scopes folder is a link', async () => {
    const realScopes = path.join(outside, 'scopes');
    fs.renameSync(path.join(workspace, 'scopes'), realScopes);
    fs.symlinkSync(realScopes, path.join(workspace, 'scopes'));
    await linkedAccount();

    const result = await restart();

    expect([result.migrated, fs.readFileSync(path.join(realScopes, SENDER_SCOPE, 'memory', 'PROFILE.md'), 'utf8')]).toEqual([0, 'likes tea']);
  });
});
