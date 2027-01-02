import { describe, it, expect } from 'vitest';
import { visibleHistory, isVisibleHistoryRow, type HistoryRow } from '../webchat-history.js';

const IMAGE_META = JSON.stringify({ media: [{ type: 'image', fileName: 'chart.png', mimeType: 'image/png' }] });

function row(role: string, content: string | null, metadata: string | null = null): HistoryRow {
  return { role, content, metadata };
}

describe('web chat history projection', () => {
  it('keeps an attachment-only reply that falls inside the limit', () => {
    const rows = [row('user', 'old'), row('assistant', 'old answer'), row('user', 'draw it'), row('assistant', '', IMAGE_META)];

    expect(visibleHistory(rows, 2)).toEqual([row('user', 'draw it'), row('assistant', '', IMAGE_META)]);
  });

  it('applies the limit after hidden rows are removed', () => {
    const rows = [row('user', 'draw it'), row('assistant', ''), row('tool', '{"ok":true}'), row('assistant', '', IMAGE_META)];

    expect(visibleHistory(rows, 2)).toEqual([row('user', 'draw it'), row('assistant', '', IMAGE_META)]);
  });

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
});
