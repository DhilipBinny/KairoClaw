/**
 * Chat file uploads are open to admins and users, not viewers. Role checks are
 * exact, so each allowed role must be listed.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { authPlugin } from '../../auth/middleware.js';
import { hashApiKey } from '../../auth/keys.js';
import { registerMediaRoutes } from '../media.js';
import type { MediaStore } from '../../media/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BOUNDARY = 'media-upload-test-boundary';

let app: FastifyInstance;
let workspace: string;
const keys: Record<string, string> = {};
const ids: Record<string, string> = {};

function createDb() {
  const sqlite = new Database(':memory:');
  const migrationsDir = path.join(__dirname, '..', '..', 'db', 'migrations', 'sqlite');
  for (const file of fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
  }
  sqlite.prepare(`INSERT INTO tenants (id, name, slug) VALUES ('t1','Test','test')`).run();
  for (const role of ['admin', 'user', 'viewer']) {
    keys[role] = `agw_sk_${role}_${crypto.randomUUID()}`;
    ids[role] = crypto.randomUUID();
    sqlite.prepare(`INSERT INTO users (id, tenant_id, name, role, api_key_hash, active, elevated) VALUES (?, 't1', ?, ?, ?, 1, 0)`)
      .run(ids[role], role, role, hashApiKey(keys[role]!));
  }
  return {
    async run(sql: string, p?: unknown[]) { return sqlite.prepare(sql).run(...(p || [])); },
    async get<T>(sql: string, p?: unknown[]) { return sqlite.prepare(sql).get(...(p || [])) as T; },
    async query<T>(sql: string, p?: unknown[]) { return sqlite.prepare(sql).all(...(p || [])) as T[]; },
    close() { sqlite.close(); },
  };
}

beforeAll(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'media-upload-'));
  const db = createDb();
  app = Fastify();
  app.decorateRequest('ctx', null);
  app.addHook('preHandler', async (request) => { (request as any).ctx = { db, config: { agent: { workspace } } }; });
  await app.register(multipart);
  await app.register(authPlugin, { db: db as any });
  await app.register(registerMediaRoutes, { mediaStore: { getPath: () => null, stats: () => ({ count: 0, totalBytes: 0 }) } as unknown as MediaStore });
  await app.ready();
});

afterAll(async () => { await app.close(); fs.rmSync(workspace, { recursive: true, force: true }); });

function upload(key?: string) {
  const body = [
    `--${BOUNDARY}`,
    'Content-Disposition: form-data; name="file"; filename="photo.png"',
    'Content-Type: image/png',
    '',
    'png-bytes',
    `--${BOUNDARY}--`,
    '',
  ].join('\r\n');
  return app.inject({
    method: 'POST', url: '/api/v1/media/upload', payload: body,
    headers: {
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
  });
}

describe('POST /api/v1/media/upload', () => {
  it.each(['admin', 'user'])('accepts an upload from a %s into their own media folder', async (role) => {
    const res = await upload(keys[role]);

    expect([res.statusCode, res.json().filePath]).toEqual([200, expect.stringMatching(new RegExp(`^scopes/${ids[role]}/media/\\d+-[0-9a-f]{12}-photo\\.png\\.png$`))]);
  });

  it('rejects a viewer', async () => {
    const res = await upload(keys.viewer);

    expect(res.statusCode).toBe(403);
  });

  it('rejects an unauthenticated request', async () => {
    const res = await upload();

    expect(res.statusCode).toBe(401);
  });

  it('gives two uploads of the same file in the same millisecond different names', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const first = (await upload(keys.admin)).json().filePath;
    const second = (await upload(keys.admin)).json().filePath;
    now.mockRestore();

    expect(first).not.toBe(second);
  });

  it('returns scopes/<id>/media/<name> when the workspace is reached through a symlink', async () => {
    const real = workspace;
    const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), 'media-link-'));
    fs.symlinkSync(real, path.join(linkParent, 'ws'));
    workspace = path.join(linkParent, 'ws');
    const filePath = (await upload(keys.admin)).json().filePath as string;
    workspace = real;
    fs.rmSync(linkParent, { recursive: true, force: true });

    expect(filePath).toMatch(new RegExp(`^scopes/${ids.admin}/media/\\d+-[0-9a-f]{12}-photo\\.png\\.png$`));
    expect(fs.existsSync(path.join(real, filePath))).toBe(true);
  });
});

describe('upload folder safety', () => {
  it('refuses to save into a media folder that is a symlink, leaving the target untouched', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'media-outside-'));
    const scopeDir = path.join(workspace, 'scopes', ids.user!);
    fs.rmSync(scopeDir, { recursive: true, force: true });
    fs.mkdirSync(scopeDir, { recursive: true });
    fs.symlinkSync(outside, path.join(scopeDir, 'media'));

    const res = await upload(keys.user);

    expect([res.statusCode, fs.readdirSync(outside)]).toEqual([500, []]);
    fs.rmSync(scopeDir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
});
