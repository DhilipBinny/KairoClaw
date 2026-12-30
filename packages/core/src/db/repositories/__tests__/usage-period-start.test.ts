import { describe, it, expect } from 'vitest';
import { startOfLocalDayUtc, startOfLocalMonthUtc } from '../usage.js';

describe('local period starts', () => {
  it('finds local midnight east of UTC', () => {
    expect(startOfLocalDayUtc('Asia/Singapore', new Date('2026-12-30T10:00:00Z'))).toBe('2026-12-29T16:00:00.000Z');
  });

  it('finds local midnight west of UTC', () => {
    expect(startOfLocalDayUtc('America/New_York', new Date('2026-12-30T10:00:00Z'))).toBe('2026-12-30T05:00:00.000Z');
  });

  it('uses the local date, not the UTC date, near midnight', () => {
    // 01:00 on 31 Dec in Singapore is still 30 Dec in UTC.
    expect(startOfLocalDayUtc('Asia/Singapore', new Date('2026-12-30T17:00:00Z'))).toBe('2026-12-30T16:00:00.000Z');
  });

  it('handles the day daylight saving starts', () => {
    // New York moves to UTC-4 at 02:00 on 8 Mar 2026; that day still started at UTC-5.
    expect(startOfLocalDayUtc('America/New_York', new Date('2026-03-08T20:00:00Z'))).toBe('2026-03-08T05:00:00.000Z');
  });

  it('handles the day after daylight saving starts', () => {
    expect(startOfLocalDayUtc('America/New_York', new Date('2026-03-09T20:00:00Z'))).toBe('2026-03-09T04:00:00.000Z');
  });

  it('finds the first of the month in local time', () => {
    expect(startOfLocalMonthUtc('Asia/Singapore', new Date('2026-12-30T10:00:00Z'))).toBe('2026-11-30T16:00:00.000Z');
  });

  it('matches UTC midnight for UTC', () => {
    expect(startOfLocalDayUtc('UTC', new Date('2026-12-30T10:00:00Z'))).toBe('2026-12-30T00:00:00.000Z');
  });

  it('starts the day at the first real hour when clocks jump forward at midnight', () => {
    // Santiago skips from 00:00 to 01:00 on 6 Sep 2026 (UTC-4 to UTC-3).
    expect(startOfLocalDayUtc('America/Santiago', new Date('2026-09-06T15:00:00Z'))).toBe('2026-09-06T04:00:00.000Z');
  });
});
