import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { messagingTools } from '../messaging.js';
import { SEND_FILE_OUTSIDE_SCOPE_ERROR } from '../../../constants.js';

const sendFile = messagingTools.find((t) => t.definition.name === 'send_file')!;

let workspace: string;

function run(filePath: string): Promise<unknown> {
  return sendFile.executor({ path: filePath }, { workspace, scopeKey: 'u-alice', user: { id: 'u-alice', role: 'user' } } as never) as Promise<unknown>;
}

beforeAll(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'send-file-'));
  fs.mkdirSync(path.join(workspace, 'scopes', 'u-alice', 'reports'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'scopes', 'u-alice', 'reports', 'q1.pdf'), 'pdf');
  fs.mkdirSync(path.join(workspace, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'shared', 'handbook.pdf'), 'pdf');
  fs.writeFileSync(path.join(workspace, 'scopes', 'u-alice', 'twice.pdf'), 'pdf');
  fs.linkSync(path.join(workspace, 'scopes', 'u-alice', 'twice.pdf'), path.join(workspace, 'scopes', 'u-alice', 'reports', 'twice-link.pdf'));
  fs.symlinkSync(path.join(workspace, 'scopes', 'u-alice', 'reports'), path.join(workspace, 'scopes', 'u-alice', 'alias'));
});

afterAll(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('send_file', () => {
  it('attaches a file from a sub-folder of the conversation\'s own folder', async () => {
    const result = await run('scopes/u-alice/reports/q1.pdf') as { _media?: Array<{ fileName: string }> };

    expect(result._media?.map((m) => m.fileName)).toEqual(['q1.pdf']);
  });

  it('refuses a shared file with a clear error instead of attaching it', async () => {
    expect(await run('shared/handbook.pdf')).toEqual({ error: SEND_FILE_OUTSIDE_SCOPE_ERROR });
  });

  it('refuses a hard-linked file before reporting success', async () => {
    expect(await run('scopes/u-alice/twice.pdf')).toEqual({ error: SEND_FILE_OUTSIDE_SCOPE_ERROR });
  });

  it('refuses a file reached through a folder symlink that points back inside the scope', async () => {
    expect(await run('scopes/u-alice/alias/q1.pdf')).toEqual({ error: SEND_FILE_OUTSIDE_SCOPE_ERROR });
  });
});
