import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { databaseUrlFromEnv, readBootstrapEnv } from '../bootstrap-env.js';

let dir: string;

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agw-bootstrap-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function secretFile(content: string): string {
  const file = path.join(dir, 'secret');
  fs.writeFileSync(file, content);
  return file;
}

describe('readBootstrapEnv', () => {
  it('reads the plain variable when no file is named', () => {
    expect(readBootstrapEnv('AGW_ADMIN_KEY', { AGW_ADMIN_KEY: 'agw_sk_plain' })).toBe('agw_sk_plain');
  });

  it('reads and trims the file named by NAME_FILE', () => {
    const env = { AGW_ADMIN_KEY_FILE: secretFile('agw_sk_from_file\n') };

    expect(readBootstrapEnv('AGW_ADMIN_KEY', env)).toBe('agw_sk_from_file');
  });

  it('prefers the file over the plain variable', () => {
    const env = { AGW_ADMIN_KEY: 'agw_sk_plain', AGW_ADMIN_KEY_FILE: secretFile('agw_sk_from_file') };

    expect(readBootstrapEnv('AGW_ADMIN_KEY', env)).toBe('agw_sk_from_file');
  });

  it('treats an empty file as unset', () => {
    expect(readBootstrapEnv('AGW_ADMIN_KEY', { AGW_ADMIN_KEY_FILE: secretFile('  \n') })).toBeUndefined();
  });

  it('fails when the named file cannot be read', () => {
    const env = { AGW_ADMIN_KEY_FILE: path.join(dir, 'missing') };

    expect(() => readBootstrapEnv('AGW_ADMIN_KEY', env)).toThrow(/AGW_ADMIN_KEY_FILE .* cannot be read \(ENOENT\)/);
  });
});

describe('databaseUrlFromEnv', () => {
  it('returns undefined for the default SQLite database', () => {
    expect(databaseUrlFromEnv({})).toBeUndefined();
  });

  it('reads the URL from AGW_DATABASE_URL_FILE', () => {
    const env = { AGW_DATABASE_URL_FILE: secretFile('postgres://kairo:pw@db:5432/kairoclaw\n') };

    expect(databaseUrlFromEnv(env)).toBe('postgres://kairo:pw@db:5432/kairoclaw');
  });
});
