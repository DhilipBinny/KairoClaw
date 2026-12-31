import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { resolveMasterKey } from '../crypto.js';
import { migrateToSecretsStore } from '../migrate.js';
import { SecretsStore } from '../store.js';

const KEY_LENGTH = 32;
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agw-secrets-'));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeFile(name: string, content: string | Buffer): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

describe('resolveMasterKey', () => {
  it('reads a raw key from AGW_MASTER_KEY_FILE', () => {
    const key = crypto.randomBytes(KEY_LENGTH);
    vi.stubEnv('AGW_MASTER_KEY_FILE', writeFile('master_key', key));

    expect(resolveMasterKey(path.join(dir, 'state'))?.equals(key)).toBe(true);
  });

  it('reads a base64 key from AGW_MASTER_KEY_FILE', () => {
    const key = crypto.randomBytes(KEY_LENGTH);
    vi.stubEnv('AGW_MASTER_KEY_FILE', writeFile('master_key', `${key.toString('base64')}\n`));

    expect(resolveMasterKey(path.join(dir, 'state'))?.equals(key)).toBe(true);
  });

  it('prefers the file over AGW_MASTER_KEY', () => {
    const fileKey = crypto.randomBytes(KEY_LENGTH);
    vi.stubEnv('AGW_MASTER_KEY', crypto.randomBytes(KEY_LENGTH).toString('base64'));
    vi.stubEnv('AGW_MASTER_KEY_FILE', writeFile('master_key', fileKey));

    expect(resolveMasterKey(path.join(dir, 'state'))?.equals(fileKey)).toBe(true);
  });

  it('refuses to start with a key file of the wrong length', () => {
    const stateDir = path.join(dir, 'state');
    vi.stubEnv('AGW_MASTER_KEY_FILE', writeFile('master_key', 'too-short'));

    expect(() => resolveMasterKey(stateDir)).toThrow(/AGW_MASTER_KEY_FILE must hold a 32-byte key/);
    expect(fs.existsSync(path.join(stateDir, 'master.key'))).toBe(false);
  });
});

describe('SecretsStore.resolveEnv', () => {
  it('resolves MCP placeholders from saved secrets only, not the environment', () => {
    vi.stubEnv('GITHUB_TOKEN', 'from-gateway-env');
    const store = new SecretsStore(dir, null, { quiet: true });

    const env = store.resolveEnv('github', { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_TOKEN}' });

    expect(env.GITHUB_PERSONAL_ACCESS_TOKEN).toBe('');
  });

  it('uses the value saved for the server', () => {
    const store = new SecretsStore(dir, null, { quiet: true });
    store.setServerSecrets('github', { GITHUB_TOKEN: 'saved-token' });

    const env = store.resolveEnv('github', { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_TOKEN}' });

    expect(env.GITHUB_PERSONAL_ACCESS_TOKEN).toBe('saved-token');
  });
});

describe('SecretsStore.resolveHeaders', () => {
  it('fills header templates from the server\'s saved secrets', () => {
    vi.stubEnv('API_TOKEN', 'from-gateway-env');
    const store = new SecretsStore(dir, null, { quiet: true });
    store.setServerSecrets('remote', { API_TOKEN: 'saved-token' });

    const headers = store.resolveHeaders('remote', { Authorization: 'Bearer ${API_TOKEN}' });

    expect(headers).toEqual({ Authorization: 'Bearer saved-token' });
  });

  it('refuses a saved header secret containing a NUL character', () => {
    const store = new SecretsStore(dir, null, { quiet: true });
    store.setServerSecrets('remote', { API_TOKEN: 'secret\0value' });

    expect(() => store.resolveHeaders('remote', { Authorization: 'Bearer ${API_TOKEN}' })).toThrow(/NUL character/);
  });

  it('refuses a saved header secret containing a line break, without echoing it', () => {
    const store = new SecretsStore(dir, null, { quiet: true });
    store.setServerSecrets('remote', { API_TOKEN: 'secret-value\nX-Injected: 1' });

    expect(() => store.resolveHeaders('remote', { Authorization: 'Bearer ${API_TOKEN}' }))
      .toThrow('MCP server "remote": header "Authorization" contains a line break or NUL character');
  });

  it('does not add saved secrets as extra headers', () => {
    const store = new SecretsStore(dir, null, { quiet: true });
    store.setServerSecrets('remote', { API_TOKEN: 'saved-token' });

    expect(store.resolveHeaders('remote', { Accept: 'application/json' })).toEqual({ Accept: 'application/json' });
  });
});

describe('SecretsStore encryption on a fresh install', () => {
  it('encrypts keys saved after the first start', () => {
    migrateToSecretsStore(dir);
    const store = new SecretsStore(dir, crypto.randomBytes(KEY_LENGTH), { quiet: true });

    store.set('providers.openai', 'apiKey', 'saved-key');

    expect(store.isEncrypted).toBe(true);
    expect(fs.existsSync(path.join(dir, 'secrets.json'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'secrets.enc'), 'utf8')).not.toContain('saved-key');
  });

  it('keeps a corrupt plaintext file instead of replacing it', () => {
    writeFile('secrets.json', '{not json');

    const store = new SecretsStore(dir, crypto.randomBytes(KEY_LENGTH), { quiet: true });

    expect(store.isEncrypted).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8')).toBe('{not json');
  });
});

describe('migrateToSecretsStore', () => {
  it('does not import provider keys from the environment or .env', () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-from-env');
    writeFile('.env', 'ANTHROPIC_API_KEY=sk-ant-from-file\n');

    migrateToSecretsStore(dir);

    const store = new SecretsStore(dir, null, { quiet: true });
    expect(store.get('providers.openai', 'apiKey')).toBeUndefined();
    expect(store.get('providers.anthropic', 'apiKey')).toBeUndefined();
  });

  it('leaves an existing corrupt secrets.json untouched', () => {
    writeFile('secrets.json', '{not json');

    migrateToSecretsStore(dir);

    expect(fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8')).toBe('{not json');
  });

  it('skips a broken legacy MCP secrets file with a warning', () => {
    writeFile('mcp-secrets.json', '{broken');

    expect(migrateToSecretsStore(dir)).toBe(0);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Skipped mcp-secrets.json'));
  });

  it('still imports legacy MCP secrets', () => {
    writeFile('mcp-secrets.json', JSON.stringify({ github: { GITHUB_TOKEN: 'legacy-token' } }));

    expect(migrateToSecretsStore(dir)).toBe(1);

    const store = new SecretsStore(dir, null, { quiet: true });
    expect(store.getServerSecrets('github')).toEqual({ GITHUB_TOKEN: 'legacy-token' });
  });
});
