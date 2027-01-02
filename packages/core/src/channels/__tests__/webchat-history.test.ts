import { describe, it, expect } from 'vitest';
import type { DisplayHistoryRow } from '@agw/types';
import { visibleHistory } from '../webchat-history.js';

const IMAGE_META = JSON.stringify({ media: [{ type: 'image', fileName: 'chart.png', mimeType: 'image/png' }] });

function row(role: string, content: string | null, metadata: string | null = null): DisplayHistoryRow {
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
});
