import { describe, it, expect } from 'vitest';
import { isVisibleHistoryRow, parseDisplayMedia, type DisplayHistoryRow } from '../display-media.js';

function meta(media: unknown): string {
  return JSON.stringify({ media });
}

describe('parseDisplayMedia', () => {
  it('returns a stored attachment exactly once, ignoring mediaRefs', () => {
    const metadata = JSON.stringify({ media: [{ type: 'image', fileName: 'chart.png', mimeType: 'image/png' }], mediaRefs: [{ fileName: 'chart.png' }] });

    expect(parseDisplayMedia(metadata)).toEqual([{ type: 'image', fileName: 'chart.png', mimeType: 'image/png' }]);
  });

  it('keeps the valid entries of mixed metadata, normalized to the known fields', () => {
    const metadata = meta([
      { type: 'image' },
      { type: 'sticker', fileName: 'a.webp' },
      null,
      'chart.png',
      { type: 'document', fileName: 'report.pdf', mimeType: 'application/pdf', filePath: '/srv/x/report.pdf' },
    ]);

    expect(parseDisplayMedia(metadata)).toEqual([{ type: 'document', fileName: 'report.pdf', mimeType: 'application/pdf' }]);
  });

  it('accepts a legacy entry without a MIME type', () => {
    expect(parseDisplayMedia(meta([{ type: 'voice', fileName: 'note.ogg' }]))).toEqual([{ type: 'voice', fileName: 'note.ogg' }]);
  });

  it.each([
    ['a path', 'a/b.png'],
    ['a Windows path', 'a\\b.png'],
    ['a dot segment', '..'],
    ['the current-folder segment', '.'],
    ['a control character', 'a\nb.png'],
    ['a blank name', '   '],
    ['an overlong name', `${'a'.repeat(300)}.png`],
  ])('rejects a file name that is %s', (_case, fileName) => {
    expect(parseDisplayMedia(meta([{ type: 'image', fileName }]))).toEqual([]);
  });

  it.each([
    ['invalid JSON', '{media:'],
    ['an empty list', meta([])],
    ['a non-list media value', JSON.stringify({ media: { type: 'image', fileName: 'a.png' } })],
    ['no metadata', null],
  ])('returns no attachments for %s', (_case, metadata) => {
    expect(parseDisplayMedia(metadata)).toEqual([]);
  });
});

const IMAGE_META = JSON.stringify({ media: [{ type: 'image', fileName: 'chart.png', mimeType: 'image/png' }] });

function row(role: string, content: string | null, metadata: string | null = null): DisplayHistoryRow {
  return { role, content, metadata };
}

describe('isVisibleHistoryRow', () => {
  it('hides tool rows even when they carry media metadata', () => {
    expect(isVisibleHistoryRow(row('tool', '{"ok":true}', IMAGE_META))).toBe(false);
  });

  it('hides a blank assistant tool_use envelope', () => {
    expect(isVisibleHistoryRow(row('assistant', '  \n', JSON.stringify({ mediaRefs: [{ fileName: 'x.png' }] })))).toBe(false);
  });

  it('hides a blank assistant row whose metadata is not JSON', () => {
    expect(isVisibleHistoryRow(row('assistant', '', '{media:'))).toBe(false);
  });

  it('hides a blank assistant row whose media list is empty', () => {
    expect(isVisibleHistoryRow(row('assistant', '', JSON.stringify({ media: [] })))).toBe(false);
  });

  it('hides a blank assistant row whose attachments are malformed', () => {
    const meta = JSON.stringify({ media: [{ type: 'image', fileName: '  ' }, { type: 'sticker', fileName: 'a.webp' }, { type: 'image', fileName: '../a.png' }, null] });

    expect(isVisibleHistoryRow(row('assistant', '', meta))).toBe(false);
  });

  it('keeps an assistant row with text', () => {
    expect(isVisibleHistoryRow(row('assistant', 'Hello'))).toBe(true);
  });

  it('keeps an attachment-only assistant reply', () => {
    expect(isVisibleHistoryRow(row('assistant', '', IMAGE_META))).toBe(true);
  });

  it('keeps a user row', () => {
    expect(isVisibleHistoryRow(row('user', 'hi'))).toBe(true);
  });
});
