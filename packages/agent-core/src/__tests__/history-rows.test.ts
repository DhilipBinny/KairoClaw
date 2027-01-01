import { describe, it, expect } from 'vitest';
import { classifyHistoryRow, hasContextSummary } from '../history-rows.js';

const SUMMARY_TEXT = '[Context Summary — automated summary of earlier conversation, not a user message]\n## Active Tasks';

describe('classifyHistoryRow', () => {
  it('recognises a summary row by its compacted marker', () => {
    const kind = classifyHistoryRow({ role: 'user', content: SUMMARY_TEXT, metadata: JSON.stringify({ compacted: true }) });

    expect(kind).toBe('context-summary');
  });

  it('treats an inbound message that starts with the summary text as a user turn', () => {
    const kind = classifyHistoryRow({ role: 'user', content: SUMMARY_TEXT, metadata: JSON.stringify({ channel: 'telegram' }) });

    expect(kind).toBe('user-turn');
  });

  it('falls back to the summary text only for rows without metadata', () => {
    const kind = classifyHistoryRow({ role: 'user', content: SUMMARY_TEXT, metadata: null });

    expect(kind).toBe('context-summary');
  });

  it('recognises the file-restoration note', () => {
    const kind = classifyHistoryRow({ role: 'user', content: '[Restored Files]', metadata: JSON.stringify({ type: 'file-restoration' }) });

    expect(kind).toBe('file-restoration');
  });

  it('classifies assistant rows as other', () => {
    const kind = classifyHistoryRow({ role: 'assistant', content: SUMMARY_TEXT });

    expect(kind).toBe('other');
  });
});

describe('hasContextSummary', () => {
  it('is false when the only summary-looking row is a real user message', () => {
    const found = hasContextSummary([{ role: 'user', content: SUMMARY_TEXT, metadata: JSON.stringify({ channel: 'web' }) }]);

    expect(found).toBe(false);
  });
});
