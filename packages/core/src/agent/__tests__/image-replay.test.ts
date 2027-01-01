import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { InboundMessage } from '@agw/types';
import { imagesToReplay, loadReplayImage, previousTurnRefs, REPLAY_NOTE, withoutReplayNote } from '../image-replay.js';
import type { HistoryRow, MediaRef } from '../media-refs.js';
import { REPLAY_IMAGE_MAX_BYTES, REPLAY_IMAGE_MAX_DIMENSION } from '../../constants.js';

const SCOPE = 'user-1';
let workspace: string;
let mediaDir: string;

function png(width: number, height: number, padding = 0): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, Buffer.alloc(padding)]);
}

function ref(fileName: string, origin: MediaRef['origin'] = 'upload', scope = SCOPE): MediaRef {
  return { origin, scope, fileName, mimeType: 'image/png' };
}

function save(fileName: string, data: Buffer = png(10, 10)): void {
  fs.writeFileSync(path.join(mediaDir, fileName), data);
}

function row(role: string, refs: MediaRef[] = [], extra: Record<string, unknown> = {}): HistoryRow {
  const meta = { ...(refs.length > 0 ? { mediaRefs: refs } : {}), ...extra };
  return { role, metadata: Object.keys(meta).length > 0 ? JSON.stringify(meta) : null };
}

const media = () => ({ workspace, scopeKey: SCOPE });

beforeEach(() => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'image-replay-')));
  mediaDir = path.join(workspace, 'scopes', SCOPE, 'media');
  fs.mkdirSync(mediaDir, { recursive: true });
});

afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('previousTurnRefs', () => {
  it('takes the last turn\'s upload and generated images, oldest first', () => {
    ['old.png', 'up.png', 'gen.png'].forEach(n => save(n));
    const rows = [row('user', [ref('old.png')]), row('assistant'), row('user', [ref('up.png')]), row('assistant', [ref('gen.png', 'generated')])];

    expect(previousTurnRefs(rows, media()).map(r => r.fileName)).toEqual(['up.png', 'gen.png']);
  });

  it('returns nothing when the last turn had no images', () => {
    save('old.png');
    const rows = [row('user', [ref('old.png')]), row('assistant'), row('user'), row('assistant')];

    expect(previousTurnRefs(rows, media())).toEqual([]);
  });

  it('keeps only the newest two images', () => {
    ['a.png', 'b.png', 'c.png'].forEach(n => save(n));
    const rows = [row('user', [ref('a.png'), ref('b.png'), ref('c.png')])];

    expect(previousTurnRefs(rows, media()).map(r => r.fileName)).toEqual(['b.png', 'c.png']);
  });

  it('ignores images from another scope, the wrong role, or no longer on disk', () => {
    save('mine.png');
    const rows = [row('user', [ref('mine.png', 'upload', 'user-2'), ref('mine.png', 'generated'), ref('gone.png')])];

    expect(previousTurnRefs(rows, media())).toEqual([]);
  });

  it('looks past the file-restoration note compaction adds', () => {
    ['up.png', 'gen.png'].forEach(n => save(n));
    const rows = [row('user', [ref('up.png')]), row('assistant', [ref('gen.png', 'generated')]), row('user', [], { type: 'file-restoration' })];

    expect(previousTurnRefs(rows, media()).map(r => r.fileName)).toEqual(['up.png', 'gen.png']);
  });

  it('takes a generated image kept after a compaction summary whose user message was summarised', () => {
    ['old.png', 'gen.png'].forEach(n => save(n));
    const rows = [row('user', [ref('old.png')]), row('user', [], { compacted: true }), row('assistant', [ref('gen.png', 'generated')])];

    expect(previousTurnRefs(rows, media()).map(r => r.fileName)).toEqual(['gen.png']);
  });

  it('does not reach back past a compaction summary', () => {
    save('old.png');
    const rows = [row('user', [ref('old.png')]), row('assistant'), row('user', [], { compacted: true })];

    expect(previousTurnRefs(rows, media())).toEqual([]);
  });

  it('returns nothing without a safe scope', () => {
    save('a.png');

    expect(previousTurnRefs([row('user', [ref('a.png')])], { workspace, scopeKey: '../x' })).toEqual([]);
  });
});

describe('loadReplayImage', () => {
  it('loads a supported image with its detected type', async () => {
    save('a.png');

    expect(await loadReplayImage(workspace, ref('a.png'))).toEqual({ data: png(10, 10).toString('base64'), mimeType: 'image/png' });
  });

  it('refuses an image over the byte budget', async () => {
    save('big.png', png(10, 10, REPLAY_IMAGE_MAX_BYTES));

    expect(await loadReplayImage(workspace, ref('big.png'))).toBeNull();
  });

  it('refuses an image larger than the dimension limit', async () => {
    save('wide.png', png(REPLAY_IMAGE_MAX_DIMENSION + 1, 10));

    expect(await loadReplayImage(workspace, ref('wide.png'))).toBeNull();
  });

  it('refuses a file that is not really an image', async () => {
    save('fake.png', Buffer.from('%PDF-1.7 pretending to be a png'));

    expect(await loadReplayImage(workspace, ref('fake.png'))).toBeNull();
  });

  it('refuses a media folder swapped for a symlink to another folder', async () => {
    const elsewhere = path.join(workspace, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'a.png'), png(10, 10));
    fs.rmSync(mediaDir, { recursive: true });
    fs.symlinkSync(elsewhere, mediaDir);

    expect(await loadReplayImage(workspace, ref('a.png'))).toBeNull();
  });

  it('refuses a FIFO without waiting on it', async () => {
    execFileSync('mkfifo', [path.join(mediaDir, 'pipe.png')]);

    expect(await loadReplayImage(workspace, ref('pipe.png'))).toBeNull();
  });

  it('refuses a symlink', async () => {
    const outside = path.join(workspace, 'outside.png');
    fs.writeFileSync(outside, png(10, 10));
    fs.symlinkSync(outside, path.join(mediaDir, 'link.png'));

    expect(await loadReplayImage(workspace, ref('link.png'))).toBeNull();
  });
});

describe('imagesToReplay', () => {
  const inbound = (extra: Partial<InboundMessage> = {}) => ({ text: 'make it darker', channel: 'telegram', chatId: 1, ...extra }) as InboundMessage;
  const img = { data: 'x', mimeType: 'image/png' };

  beforeEach(() => save('a.png'));

  it('replays the previous turn\'s image', async () => {
    expect(await imagesToReplay(inbound(), [row('user', [ref('a.png')])], media(), true)).toHaveLength(1);
  });

  it('skips when the model cannot see images', async () => {
    expect(await imagesToReplay(inbound(), [row('user', [ref('a.png')])], media(), false)).toEqual([]);
  });

  it('skips when the message brings its own image', async () => {
    expect(await imagesToReplay(inbound({ images: [img] }), [row('user', [ref('a.png')])], media(), true)).toEqual([]);
  });

  it('skips when the message quotes an image', async () => {
    const quoted = inbound({ replyContext: { senderName: 'Sam', fromAssistant: false, images: [img] } });

    expect(await imagesToReplay(quoted, [row('user', [ref('a.png')])], media(), true)).toEqual([]);
  });
});

describe('withoutReplayNote', () => {
  it('removes the note from the end of the text', () => {
    expect(withoutReplayNote(`make it darker${REPLAY_NOTE}`)).toBe('make it darker');
  });

  it('leaves the same words alone when the user typed them mid-message', () => {
    const typed = `quote:${REPLAY_NOTE} and more`;

    expect(withoutReplayNote(typed)).toBe(typed);
  });
});
