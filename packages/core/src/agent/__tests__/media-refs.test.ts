import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Message } from '@agw/types';
import {
  addHistoryMediaNotes,
  generatedMediaRef,
  parseMediaRefs,
  saveUploadedImages,
  type MediaRef,
} from '../media-refs.js';
import { HISTORY_MEDIA_NOTES_MAX } from '../../constants.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');
const USER_SCOPE = 'user-1';
const GROUP_SCOPE = 'group_telegram_-100';

let workspace: string;

beforeEach(() => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'media-refs-')));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function putFile(scope: string, fileName: string): void {
  const dir = path.join(workspace, 'scopes', scope, 'media');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, fileName), 'x');
}

function ref(over: Partial<MediaRef> = {}): MediaRef {
  return { origin: 'upload', scope: USER_SCOPE, fileName: '1-a.png', mimeType: 'image/png', ...over };
}

function meta(refs: unknown): string {
  return JSON.stringify({ mediaRefs: refs });
}

function history(rows: Array<{ role: string; metadata: string | null; content?: string }>): Message[] {
  return rows.map(r => ({ role: r.role as Message['role'], content: r.content ?? 'text' }));
}

describe('saveUploadedImages', () => {
  it('saves into the conversation scope folder with owner-only permissions', async () => {
    const refs = await saveUploadedImages([{ data: PNG, mimeType: 'image/png' }], { workspace, scopeKey: USER_SCOPE });

    const file = path.join(workspace, 'scopes', USER_SCOPE, 'media', refs[0]!.fileName);
    expect(refs).toEqual([{ origin: 'upload', scope: USER_SCOPE, fileName: expect.stringMatching(/^\d+-[a-f0-9]{8}\.png$/), mimeType: 'image/png' }]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('uses the image type found in the bytes over the declared type', async () => {
    const refs = await saveUploadedImages([{ data: PNG, mimeType: 'image/jpeg' }], { workspace, scopeKey: USER_SCOPE });

    expect([refs[0]!.mimeType, path.extname(refs[0]!.fileName)]).toEqual(['image/png', '.png']);
  });

  it('saves unrecognised bytes with an unsupported declared type as JPEG', async () => {
    const unknown = Buffer.from('not an image').toString('base64');

    const refs = await saveUploadedImages([{ data: unknown, mimeType: 'image/heic' }], { workspace, scopeKey: USER_SCOPE });

    expect([refs[0]!.mimeType, path.extname(refs[0]!.fileName)]).toEqual(['image/jpeg', '.jpg']);
  });

  it.each([
    ['no scope', null],
    ['a traversal scope', '../escape'],
  ])('saves nothing with %s', async (_case, scopeKey) => {
    const refs = await saveUploadedImages([{ data: PNG, mimeType: 'image/png' }], { workspace, scopeKey });

    expect(refs).toEqual([]);
  });

  it.each([
    ['the scopes folder', ['scopes']],
    ['the scope folder', ['scopes', USER_SCOPE]],
  ])('creates nothing outside the workspace when %s is a symlink', async (_case, linkParts) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'media-outside-'));
    fs.mkdirSync(path.join(workspace, ...linkParts.slice(0, -1)), { recursive: true });
    fs.symlinkSync(outside, path.join(workspace, ...linkParts));

    const refs = await saveUploadedImages([{ data: PNG, mimeType: 'image/png' }], { workspace, scopeKey: USER_SCOPE });

    expect([refs, fs.readdirSync(outside)]).toEqual([[], []]);
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('refuses a media folder that is a symlink to another location', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'media-outside-'));
    fs.mkdirSync(path.join(workspace, 'scopes', USER_SCOPE), { recursive: true });
    fs.symlinkSync(outside, path.join(workspace, 'scopes', USER_SCOPE, 'media'));

    const refs = await saveUploadedImages([{ data: PNG, mimeType: 'image/png' }], { workspace, scopeKey: USER_SCOPE });

    expect([refs, fs.readdirSync(outside)]).toEqual([[], []]);
    fs.rmSync(outside, { recursive: true, force: true });
  });
});

describe('parseMediaRefs', () => {
  it('reads valid references', () => {
    expect(parseMediaRefs(meta([ref()]))).toEqual([ref()]);
  });

  it.each([
    ['a traversal file name', ref({ fileName: '../x.png' })],
    ['a hidden file name', ref({ fileName: '.env' })],
    ['a traversal scope', ref({ scope: '../other' })],
    ['an unknown origin', ref({ origin: 'tool' as never })],
    ['a non-image type', ref({ mimeType: 'text/html' })],
  ])('drops a reference with %s', (_case, bad) => {
    expect(parseMediaRefs(meta([bad, ref()]))).toEqual([ref()]);
  });

  it.each([
    ['a numeric scope', { ...ref(), scope: 123 }],
    ['an object scope', { ...ref(), scope: { toString: () => USER_SCOPE } }],
    ['an array file name', { ...ref(), fileName: ['1-a.png'] }],
    ['a numeric type', { ...ref(), mimeType: 7 }],
    ['a null entry', null],
  ])('drops %s without throwing', (_case, bad) => {
    expect(parseMediaRefs(meta([bad, ref()]))).toEqual([ref()]);
  });

  it('returns nothing for malformed metadata', () => {
    expect([parseMediaRefs('{not json'), parseMediaRefs(null), parseMediaRefs('"text"')]).toEqual([[], [], []]);
  });

  it('reads older file-name-only uploads only when a legacy scope is given', () => {
    const legacy = JSON.stringify({ images: ['1-a.png', '../x.jpg'] });

    expect([parseMediaRefs(legacy), parseMediaRefs(legacy, USER_SCOPE)]).toEqual([[], [ref()]]);
  });
});

describe('generatedMediaRef', () => {
  it('records an image saved in the conversation scope folder', () => {
    putFile(USER_SCOPE, 'gen-1.png');
    const filePath = path.join(workspace, 'scopes', USER_SCOPE, 'media', 'gen-1.png');

    expect(generatedMediaRef({ filePath, fileName: 'gen-1.png', mimeType: 'image/png' }, { workspace, scopeKey: USER_SCOPE }))
      .toEqual({ origin: 'generated', scope: USER_SCOPE, fileName: 'gen-1.png', mimeType: 'image/png' });
  });

  it('ignores an attachment elsewhere that shares a file name with one in the scope folder', () => {
    putFile(USER_SCOPE, 'gen-1.png');
    putFile('user-2', 'gen-1.png');
    const filePath = path.join(workspace, 'scopes', 'user-2', 'media', 'gen-1.png');

    expect(generatedMediaRef({ filePath, fileName: 'gen-1.png', mimeType: 'image/png' }, { workspace, scopeKey: USER_SCOPE })).toBeNull();
  });

  it('ignores an image saved outside the conversation scope folder', () => {
    putFile('user-2', 'gen-1.png');
    const filePath = path.join(workspace, 'scopes', 'user-2', 'media', 'gen-1.png');

    expect(generatedMediaRef({ filePath, fileName: 'gen-1.png', mimeType: 'image/png' }, { workspace, scopeKey: USER_SCOPE })).toBeNull();
  });
});

describe('addHistoryMediaNotes', () => {
  it('notes uploads on user messages and generated images on replies', () => {
    putFile(USER_SCOPE, '1-a.png');
    putFile(USER_SCOPE, 'gen-1.png');
    const rows = [
      { role: 'user', metadata: meta([ref()]) },
      { role: 'assistant', metadata: meta([ref({ origin: 'generated', fileName: 'gen-1.png' })]) },
    ];
    const messages = history(rows);

    addHistoryMediaNotes(rows, messages, { workspace, scopeKey: USER_SCOPE });

    expect(messages.map(m => m.content)).toEqual([
      'text\n\n[Attached images saved at: scopes/user-1/media/1-a.png]',
      'text\n\n[Images sent with this reply, saved at: scopes/user-1/media/gen-1.png]',
    ]);
  });

  it('gives an image-only message content so it is not dropped as empty', () => {
    putFile(USER_SCOPE, '1-a.png');
    const rows = [{ role: 'user', metadata: meta([ref()]), content: '' }];
    const messages = history(rows);

    addHistoryMediaNotes(rows, messages, { workspace, scopeKey: USER_SCOPE });

    expect(messages[0]!.content).toBe('\n\n[Attached images saved at: scopes/user-1/media/1-a.png]');
  });

  it('skips images from another scope and files that no longer exist', () => {
    putFile('user-2', '1-a.png');
    const rows = [
      { role: 'user', metadata: meta([ref({ scope: 'user-2' })]) },
      { role: 'user', metadata: meta([ref({ fileName: 'gone.png' })]) },
    ];
    const messages = history(rows);

    addHistoryMediaNotes(rows, messages, { workspace, scopeKey: USER_SCOPE });

    expect(messages.map(m => m.content)).toEqual(['text', 'text']);
  });

  it('notes only the current group\'s images, whoever sent them', () => {
    putFile(GROUP_SCOPE, '1-a.png');
    putFile('group_telegram_-200', '2-b.png');
    const rows = [
      { role: 'user', metadata: meta([ref({ scope: GROUP_SCOPE })]) },
      { role: 'user', metadata: meta([ref({ scope: 'group_telegram_-200', fileName: '2-b.png' })]) },
    ];
    const messages = history(rows);

    addHistoryMediaNotes(rows, messages, { workspace, scopeKey: GROUP_SCOPE });

    expect(messages.map(m => m.content)).toEqual(['text\n\n[Attached images saved at: scopes/group_telegram_-100/media/1-a.png]', 'text']);
  });

  it('skips a file replaced by a symlink', () => {
    const outside = path.join(workspace, 'secret.png');
    fs.writeFileSync(outside, 'x');
    fs.mkdirSync(path.join(workspace, 'scopes', USER_SCOPE, 'media'), { recursive: true });
    fs.symlinkSync(outside, path.join(workspace, 'scopes', USER_SCOPE, 'media', '1-a.png'));
    const rows = [{ role: 'user', metadata: meta([ref()]) }];
    const messages = history(rows);

    addHistoryMediaNotes(rows, messages, { workspace, scopeKey: USER_SCOPE });

    expect(messages[0]!.content).toBe('text');
  });

  it('reads older file-name-only uploads in a personal chat', () => {
    putFile(USER_SCOPE, '1-a.png');
    const rows = [{ role: 'user', metadata: JSON.stringify({ images: ['1-a.png'] }) }];
    const messages = history(rows);

    addHistoryMediaNotes(rows, messages, { workspace, scopeKey: USER_SCOPE });

    expect(messages[0]!.content).toContain('scopes/user-1/media/1-a.png');
  });

  it('ignores older file-name-only uploads in a group chat, whose folder they were never saved in', () => {
    putFile(GROUP_SCOPE, '1-a.png');
    const rows = [{ role: 'user', metadata: JSON.stringify({ images: ['1-a.png'] }) }];
    const messages = history(rows);

    addHistoryMediaNotes(rows, messages, { workspace, scopeKey: GROUP_SCOPE });

    expect(messages[0]!.content).toBe('text');
  });

  it('notes at most the newest HISTORY_MEDIA_NOTES_MAX images', () => {
    const rows = Array.from({ length: HISTORY_MEDIA_NOTES_MAX + 2 }, (_, i) => {
      putFile(USER_SCOPE, `${i}-a.png`);
      return { role: 'user', metadata: meta([ref({ fileName: `${i}-a.png` })]) };
    });
    const messages = history(rows);

    addHistoryMediaNotes(rows, messages, { workspace, scopeKey: USER_SCOPE });

    const noted = messages.map(m => (m.content as string).includes('saved at'));
    expect(noted).toEqual([false, false, ...Array(HISTORY_MEDIA_NOTES_MAX).fill(true)]);
  });

  it('leaves the stored rows unchanged', () => {
    putFile(USER_SCOPE, '1-a.png');
    const rows = [{ role: 'user', metadata: meta([ref()]) }];
    const before = JSON.stringify(rows);

    addHistoryMediaNotes(rows, history(rows), { workspace, scopeKey: USER_SCOPE });

    expect(JSON.stringify(rows)).toBe(before);
  });

  it('does nothing when rows and messages do not line up', () => {
    putFile(USER_SCOPE, '1-a.png');
    const rows = [{ role: 'user', metadata: meta([ref()]) }];
    const messages = history([...rows, { role: 'user', metadata: null }]);

    addHistoryMediaNotes(rows, messages, { workspace, scopeKey: USER_SCOPE });

    expect(messages.map(m => m.content)).toEqual(['text', 'text']);
  });
});
