import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveScreenshot } from '../browse.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-shot-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('saveScreenshot', () => {
  it('saves a group chat\'s screenshot in the group\'s media folder', async () => {
    const saved = await saveScreenshot(workspace, 'group_telegram_-100', 'jpg', JPEG);

    expect(path.dirname(saved.filePath)).toBe(path.join(fs.realpathSync(workspace), 'scopes', 'group_telegram_-100', 'media'));
  });

  it('saves an unlinked sender\'s screenshot in that sender\'s own scope', async () => {
    const saved = await saveScreenshot(workspace, 'telegram:12345', 'png', JPEG);

    expect(fs.readFileSync(saved.filePath)).toEqual(JPEG);
  });

  it('refuses to save without a conversation scope and writes nothing to shared/', async () => {
    await expect(saveScreenshot(workspace, null, 'jpg', JPEG)).rejects.toThrow();

    expect(fs.existsSync(path.join(workspace, 'shared'))).toBe(false);
  });
});
