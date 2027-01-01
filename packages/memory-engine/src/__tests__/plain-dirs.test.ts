import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolvePlainDirSync, resolvePlainDir, plainDirExistsSync } from '../plain-dirs.js';
import { ensureScopeDir } from '../scope.js';

let ws: string;
let outside: string;

beforeEach(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), 'plain-dirs-'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'plain-dirs-outside-'));
});

afterEach(() => {
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

const sender = { name: 'Ana', channel: 'telegram', userId: 42 };

describe('resolvePlainDirSync', () => {
  it('creates every missing level and returns the real path', () => {
    const dir = resolvePlainDirSync(ws, path.join('scopes', 'u1', 'media'));

    expect(dir).toBe(path.join(fs.realpathSync(ws), 'scopes', 'u1', 'media'));
    expect(fs.statSync(dir).isDirectory()).toBe(true);
  });

  it('accepts folders that already exist', () => {
    fs.mkdirSync(path.join(ws, 'scopes', 'u1'), { recursive: true });

    expect(() => resolvePlainDirSync(ws, path.join('scopes', 'u1'))).not.toThrow();
  });

  it('refuses a level that is a symlink and creates nothing behind it', () => {
    fs.symlinkSync(outside, path.join(ws, 'scopes'));

    expect(() => resolvePlainDirSync(ws, path.join('scopes', 'u1', 'media'))).toThrow(/not a plain folder/);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('refuses a regular file where a folder is expected', () => {
    fs.writeFileSync(path.join(ws, 'scopes'), 'x');

    expect(() => resolvePlainDirSync(ws, 'scopes')).toThrow(/not a plain folder/);
  });

  it('rejects traversal segments', () => {
    expect(() => resolvePlainDirSync(ws, 'scopes/../etc')).toThrow(/Invalid/);
  });

  it('tolerates a folder created concurrently by another caller', async () => {
    const rel = path.join('scopes', 'u1', 'media');

    const results = await Promise.all([resolvePlainDir(ws, rel), resolvePlainDir(ws, rel), resolvePlainDir(ws, rel)]);

    expect(new Set(results).size).toBe(1);
  });
});

describe('plainDirExistsSync', () => {
  it('is false for a missing folder and true once created', () => {
    const before = plainDirExistsSync(ws, path.join('scopes', 'u1'));
    resolvePlainDirSync(ws, path.join('scopes', 'u1'));

    expect([before, plainDirExistsSync(ws, path.join('scopes', 'u1'))]).toEqual([false, true]);
  });

  it('throws instead of answering when a level is a symlink', () => {
    fs.mkdirSync(path.join(ws, 'scopes'));
    fs.symlinkSync(outside, path.join(ws, 'scopes', 'u1'));

    expect(() => plainDirExistsSync(ws, path.join('scopes', 'u1'))).toThrow(/not a plain folder/);
  });
});

describe('ensureScopeDir with planted symlinks', () => {
  it.each([
    ['scopes'],
    [path.join('scopes', 'u1')],
    [path.join('scopes', 'u1', 'memory')],
    [path.join('scopes', 'u1', 'memory', 'sessions')],
    [path.join('scopes', 'u1', 'memory', 'session-context')],
    [path.join('scopes', 'u1', 'documents')],
    [path.join('scopes', 'u1', 'media')],
  ])('refuses when %s is a symlink, leaving the target untouched', (rel) => {
    fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
    fs.symlinkSync(outside, path.join(ws, rel));

    expect(() => ensureScopeDir(ws, 'u1', sender)).toThrow(/not a plain folder/);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('refuses a scope folder linked into another user\'s scope', () => {
    ensureScopeDir(ws, 'victim', sender);
    fs.symlinkSync(path.join(ws, 'scopes', 'victim'), path.join(ws, 'scopes', 'attacker'));

    expect(() => ensureScopeDir(ws, 'attacker', sender)).toThrow(/not a plain folder/);
  });

  it('does not follow or overwrite a USER.md symlink planted in an existing scope', () => {
    const target = path.join(outside, 'target.txt');
    fs.writeFileSync(target, 'original');
    fs.mkdirSync(path.join(ws, 'scopes', 'u1'), { recursive: true });
    fs.symlinkSync(target, path.join(ws, 'scopes', 'u1', 'USER.md'));

    ensureScopeDir(ws, 'u1', sender);

    expect(fs.readFileSync(target, 'utf8')).toBe('original');
  });

  it('seeds USER.md for a new personal scope', () => {
    ensureScopeDir(ws, 'u1', sender);

    expect(fs.readFileSync(path.join(ws, 'scopes', 'u1', 'USER.md'), 'utf8')).toContain('**Name**: Ana');
  });

  it('does not seed USER.md for a group scope', () => {
    ensureScopeDir(ws, 'group_telegram_1', sender);

    expect(fs.existsSync(path.join(ws, 'scopes', 'group_telegram_1', 'USER.md'))).toBe(false);
  });

  it('does not re-seed USER.md for an existing scope', () => {
    ensureScopeDir(ws, 'u1', sender);
    fs.writeFileSync(path.join(ws, 'scopes', 'u1', 'USER.md'), 'edited by the agent');

    ensureScopeDir(ws, 'u1', { ...sender, name: 'Someone else' });

    expect(fs.readFileSync(path.join(ws, 'scopes', 'u1', 'USER.md'), 'utf8')).toBe('edited by the agent');
  });
});
