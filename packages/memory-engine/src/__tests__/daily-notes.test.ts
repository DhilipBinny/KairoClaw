import { describe, it, expect } from 'vitest';
import { formatDailyEntry, newestEntriesWithin } from '../daily-notes.js';

const entry = (time: string, body: string) => formatDailyEntry(time, 'telegram', body);
const notes = [entry('08:00:00', 'Old fact A'), entry('12:00:00', 'Middle fact B'), entry('18:00:00', 'Newest fact C')].join('');

describe('newestEntriesWithin', () => {
  it('returns a file already within budget unchanged', () => {
    expect(newestEntriesWithin(notes, notes.length)).toBe(notes);
  });

  // Each entry is 36 characters; two entries plus a separator need 73.
  it('keeps the newest entries and drops the oldest when over budget', () => {
    const result = newestEntriesWithin(notes, 75);

    expect(result).toContain('Newest fact C');
    expect(result).toContain('Middle fact B');
    expect(result).not.toContain('Old fact A');
  });

  it('renders kept entries in chronological order', () => {
    const result = newestEntriesWithin(notes, 75);

    expect(result).toBe('## 12:00:00 (telegram)\nMiddle fact B\n## 18:00:00 (telegram)\nNewest fact C');
  });

  it('keeps the header and the end of an entry that alone exceeds the budget', () => {
    const long = entry('09:00:00', `start ${'x'.repeat(500)} finish`);

    const result = newestEntriesWithin(long, 60);

    expect(result.startsWith('## 09:00:00 (telegram)\n…')).toBe(true);
    expect(result.endsWith('finish')).toBe(true);
  });

  it('keeps the header and marker when they exactly fill the budget', () => {
    const long = entry('09:00:00', 'x'.repeat(100));
    const prefix = '## 09:00:00 (telegram)\n…';

    expect(newestEntriesWithin(long, prefix.length)).toBe(prefix);
  });

  it('never exceeds the budget', () => {
    const sizes = [1, 5, 22, 23, 40, 70, 100];

    const lengths = sizes.map(max => newestEntriesWithin(notes, max).length);

    expect(lengths.every((len, i) => len <= sizes[i]!)).toBe(true);
  });

  it('returns an empty string for a zero budget', () => {
    expect(newestEntriesWithin(notes, 0)).toBe('');
  });

  it('does not split an entry at a markdown heading inside its body', () => {
    const withHeading = entry('08:00:00', 'Old') + entry('10:00:00', 'Plan:\n## Steps\n1. book flights');

    const result = newestEntriesWithin(withHeading, 60);

    expect(result).toContain('## 10:00:00 (telegram)\nPlan:\n## Steps\n1. book flights');
  });

  it('handles CRLF line endings', () => {
    const crlf = notes.replace(/\n/g, '\r\n');

    const result = newestEntriesWithin(crlf, 80);

    expect(result).toContain('Newest fact C');
    expect(result).not.toContain('Old fact A');
  });

  it('keeps the most recent characters of a file without entry headers', () => {
    const plain = `${'a'.repeat(100)}LATEST`;

    expect(newestEntriesWithin(plain, 10)).toBe('aaaaLATEST');
  });

  it('keeps a preamble only when every entry already fits', () => {
    const withPreamble = `Preamble line\n${notes}`;

    const tight = newestEntriesWithin(withPreamble, 75);
    // Over budget only because of trailing blank lines: every entry fits, so the preamble stays.
    const padded = `${withPreamble}${'\n'.repeat(50)}`;
    const roomy = newestEntriesWithin(padded, withPreamble.length);

    expect(tight).not.toContain('Preamble line');
    expect(roomy.startsWith('Preamble line')).toBe(true);
  });
});
