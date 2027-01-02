import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ToolExecutionContext } from '@agw/types';
import { scopedSafePath } from '../safe-path.js';

let workspace: string;

function userContext(scopeKey: string): ToolExecutionContext {
  return { scopeKey, user: { id: scopeKey, role: 'user' } } as unknown as ToolExecutionContext;
}

beforeEach(() => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agw-scoped-path-')));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('scopedSafePath for inbound channel files', () => {
  it.each([
    ['an unlinked sender', 'scopes/telegram:999/media/1-aa.txt'],
    ['a group', 'scopes/group_telegram_-1001/media/1-aa.txt'],
    ['another account', 'scopes/acct-other/media/1-aa.txt'],
  ])('refuses an ordinary account a file in the scope of %s', (_label, file) => {
    expect(() => scopedSafePath(file, workspace, userContext('acct-1'))).toThrow(/Access denied/);
  });

  it('allows the account its own scope', () => {
    const resolved = scopedSafePath('scopes/acct-1/media/1-aa.txt', workspace, userContext('acct-1'));

    expect(resolved).toBe(path.join(workspace, 'scopes', 'acct-1', 'media', '1-aa.txt'));
  });

  it('still allows a file deliberately placed in shared media', () => {
    const resolved = scopedSafePath('shared/media/notice.txt', workspace, userContext('acct-1'));

    expect(resolved).toBe(path.join(workspace, 'shared', 'media', 'notice.txt'));
  });
});
