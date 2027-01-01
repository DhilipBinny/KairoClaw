import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { isSessionExpired } from '../session-lifecycle.js';
import type { SessionRow } from '../../db/repositories/session.js';

// Use a resetHour far ahead of "now" so the daily reset boundary never
// interferes with idle-only tests. Adding 12 hours ensures that any
// session from minutesAgo(N) or hoursAgo(N) is always AFTER the most
// recent reset boundary, so only the idle check determines expiry.
const SAFE_RESET_HOUR = (new Date().getUTCHours() + 12) % 24;
const IDLE_ONLY_CONFIG = { resetHour: SAFE_RESET_HOUR, idleMinutes: 60 };
const IDLE_DISABLED_CONFIG = { resetHour: SAFE_RESET_HOUR, idleMinutes: 0 };

function makeSession(updatedAt: string): SessionRow {
  return {
    id: 'test-session',
    tenant_id: 'default',
    user_id: null,
    channel: 'telegram',
    chat_id: 'telegram:123',
    model: null,
    input_tokens: 0,
    output_tokens: 0,
    turns: 5,
    metadata: '{}',
    created_at: updatedAt,
    updated_at: updatedAt,
    expires_at: null,
  };
}

function minutesAgo(n: number): string {
  return new Date(Date.now() - n * 60_000).toISOString();
}

function hoursAgo(n: number): string {
  return new Date(Date.now() - n * 60 * 60_000).toISOString();
}

function daysAgo(n: number): string {
  return new Date(Date.now() - n * 24 * 60 * 60_000).toISOString();
}

describe('isSessionExpired', () => {
  describe('idle timeout', () => {
    it('returns false when idleMinutes is 0 (disabled)', () => {
      expect(isSessionExpired(
        makeSession(minutesAgo(5)),
        IDLE_DISABLED_CONFIG,
      )).toBe(false);
    });

    it('returns true when idle longer than idleMinutes', () => {
      expect(isSessionExpired(
        makeSession(hoursAgo(2)),
        IDLE_ONLY_CONFIG,
      )).toBe(true);
    });

    it('returns false when within idle window', () => {
      expect(isSessionExpired(
        makeSession(minutesAgo(5)),
        IDLE_ONLY_CONFIG,
      )).toBe(false);
    });

    it('returns true just past the boundary', () => {
      const justPast = new Date(Date.now() - 60 * 60_000 - 1000).toISOString();
      expect(isSessionExpired(
        makeSession(justPast),
        IDLE_ONLY_CONFIG,
      )).toBe(true);
    });

    it('returns false well before the boundary', () => {
      expect(isSessionExpired(
        makeSession(minutesAgo(30)),
        IDLE_ONLY_CONFIG,
      )).toBe(false);
    });
  });

  describe('daily reset boundary', () => {
    it('returns true for old sessions', () => {
      expect(isSessionExpired(
        makeSession(daysAgo(2)),
        { resetHour: SAFE_RESET_HOUR, idleMinutes: 0 },
      )).toBe(true);
    });

    it('returns true for sessions from weeks ago', () => {
      expect(isSessionExpired(
        makeSession(daysAgo(14)),
        { resetHour: SAFE_RESET_HOUR, idleMinutes: 0 },
      )).toBe(true);
    });

    it('returns false for a very recent session', () => {
      expect(isSessionExpired(
        makeSession(minutesAgo(1)),
        { resetHour: SAFE_RESET_HOUR, idleMinutes: 0 },
      )).toBe(false);
    });
  });

  describe('combined checks', () => {
    it('idle expires a recent session past the idle window', () => {
      expect(isSessionExpired(
        makeSession(hoursAgo(2)),
        { resetHour: SAFE_RESET_HOUR, idleMinutes: 60 },
      )).toBe(true);
    });

    it('returns false when both checks pass (recent session)', () => {
      expect(isSessionExpired(
        makeSession(minutesAgo(5)),
        { resetHour: SAFE_RESET_HOUR, idleMinutes: 60 },
      )).toBe(false);
    });

    it('reset expires old sessions even when idle is disabled', () => {
      expect(isSessionExpired(
        makeSession(daysAgo(3)),
        { resetHour: SAFE_RESET_HOUR, idleMinutes: 0 },
      )).toBe(true);
    });
  });

  describe('edge cases', () => {
    it('returns false for invalid updated_at', () => {
      expect(isSessionExpired(
        makeSession('invalid-date'),
        IDLE_ONLY_CONFIG,
      )).toBe(false);
    });

    it('handles resetHour at midnight (0)', () => {
      expect(isSessionExpired(
        makeSession(daysAgo(2)),
        { resetHour: 0, idleMinutes: 0 },
      )).toBe(true);
    });

    it('handles resetHour at 23', () => {
      expect(isSessionExpired(
        makeSession(daysAgo(2)),
        { resetHour: 23, idleMinutes: 0 },
      )).toBe(true);
    });

    it('accepts timezone parameter without error', () => {
      expect(isSessionExpired(
        makeSession(daysAgo(2)),
        { resetHour: SAFE_RESET_HOUR, idleMinutes: 0 },
        'Asia/Singapore',
      )).toBe(true);
    });
  });

  // The server process usually runs in UTC while the configured timezone is
  // the users' own, so the boundary must not depend on the process timezone.
  describe('daily reset when the server clock is UTC', () => {
    const SGT_RESET_4AM = { resetHour: 4, idleMinutes: 0 };

    beforeEach(() => {
      vi.stubEnv('TZ', 'UTC');
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    it('keeps a session used seconds ago between 4 AM and noon SGT', () => {
      vi.setSystemTime(new Date('2027-01-01T02:03:55Z')); // 10:03 SGT

      expect(isSessionExpired(
        makeSession('2027-01-01T02:03:28Z'),
        SGT_RESET_4AM,
        'Asia/Singapore',
      )).toBe(false);
    });

    it('keeps a session used after 4 AM SGT today', () => {
      vi.setSystemTime(new Date('2027-01-01T10:00:00Z')); // 18:00 SGT

      expect(isSessionExpired(
        makeSession('2026-12-31T20:30:00Z'), // 04:30 SGT
        SGT_RESET_4AM,
        'Asia/Singapore',
      )).toBe(false);
    });

    it('expires a session last used before 4 AM SGT today', () => {
      vi.setSystemTime(new Date('2027-01-01T02:00:00Z')); // 10:00 SGT

      expect(isSessionExpired(
        makeSession('2026-12-31T19:30:00Z'), // 03:30 SGT
        SGT_RESET_4AM,
        'Asia/Singapore',
      )).toBe(true);
    });

    it('places the boundary correctly on a daylight-saving change day', () => {
      vi.setSystemTime(new Date('2027-03-14T16:00:00Z')); // 12:00 EDT, after the 02:00 jump

      expect(isSessionExpired(
        makeSession('2027-03-14T05:30:00Z'), // 00:30 EST, before the 01:00 reset
        { resetHour: 1, idleMinutes: 0 },
        'America/New_York',
      )).toBe(true);
    });

    it('uses yesterday\'s own offset the morning after clocks go forward', () => {
      vi.setSystemTime(new Date('2027-03-14T07:30:00Z')); // 03:30 EDT, reset at 04:00 not yet reached

      expect(isSessionExpired(
        makeSession('2027-03-13T08:30:00Z'), // 03:30 EST yesterday, before yesterday's 04:00 reset
        { resetHour: 4, idleMinutes: 0 },
        'America/New_York',
      )).toBe(true);
    });

    it('uses yesterday\'s own offset the morning after clocks go back', () => {
      vi.setSystemTime(new Date('2027-11-07T08:30:00Z')); // 03:30 EST, reset at 04:00 not yet reached

      expect(isSessionExpired(
        makeSession('2027-11-06T08:15:00Z'), // 04:15 EDT yesterday, after yesterday's 04:00 reset
        { resetHour: 4, idleMinutes: 0 },
        'America/New_York',
      )).toBe(false);
    });

    it('falls back to UTC for invalid timezone', () => {
      vi.setSystemTime(new Date('2027-01-01T05:00:00Z'));
      const cfg = { resetHour: 4, idleMinutes: 0 };

      const beforeUtcReset = isSessionExpired(makeSession('2027-01-01T03:30:00Z'), cfg, 'Invalid/Timezone');
      const afterUtcReset = isSessionExpired(makeSession('2027-01-01T04:30:00Z'), cfg, 'Invalid/Timezone');

      expect([beforeUtcReset, afterUtcReset]).toEqual([true, false]);
    });

    // [case, now, last activity, resetHour, timezone, expected expired]
    it.each([
      ['midnight SGT, 1 ms before', '2027-01-01T05:00:00Z', '2026-12-31T15:59:59.999Z', 0, 'Asia/Singapore', true],
      ['midnight SGT, exactly at', '2027-01-01T05:00:00Z', '2026-12-31T16:00:00.000Z', 0, 'Asia/Singapore', false],
      ['23:00 SGT yesterday, 1 ms before', '2027-01-01T05:00:00Z', '2026-12-31T14:59:59.999Z', 23, 'Asia/Singapore', true],
      ['23:00 SGT yesterday, exactly at', '2027-01-01T05:00:00Z', '2026-12-31T15:00:00.000Z', 23, 'Asia/Singapore', false],
      ['Kathmandu +5:45, 1 ms before', '2027-01-01T05:00:00Z', '2026-12-31T22:14:59.999Z', 4, 'Asia/Kathmandu', true],
      ['Kathmandu +5:45, exactly at', '2027-01-01T05:00:00Z', '2026-12-31T22:15:00.000Z', 4, 'Asia/Kathmandu', false],
      ['skipped 02:00 New York moves to 03:00 EDT, 1 ms before', '2027-03-14T08:00:00Z', '2027-03-14T06:59:59.999Z', 2, 'America/New_York', true],
      ['skipped 02:00 New York moves to 03:00 EDT, exactly at', '2027-03-14T08:00:00Z', '2027-03-14T07:00:00.000Z', 2, 'America/New_York', false],
      ['skipped 02:00 New York does not reset early', '2027-03-14T06:30:00Z', '2027-03-14T05:50:00Z', 2, 'America/New_York', false],
      ['skipped 02:00 Lord Howe moves to 02:30, 1 ms before', '2027-10-03T00:00:00Z', '2027-10-02T15:29:59.999Z', 2, 'Australia/Lord_Howe', true],
      ['skipped 02:00 Lord Howe moves to 02:30, exactly at', '2027-10-03T00:00:00Z', '2027-10-02T15:30:00.000Z', 2, 'Australia/Lord_Howe', false],
      ['repeated 01:00 New York uses first occurrence, 1 ms before', '2027-11-07T07:00:00Z', '2027-11-07T04:59:59.999Z', 1, 'America/New_York', true],
      ['repeated 01:00 New York, between occurrences', '2027-11-07T07:00:00Z', '2027-11-07T05:30:00Z', 1, 'America/New_York', false],
      ['repeated 02:00 Berlin uses first occurrence, 1 ms before', '2027-10-31T03:00:00Z', '2027-10-30T23:59:59.999Z', 2, 'Europe/Berlin', true],
      ['repeated 02:00 Berlin, between occurrences', '2027-10-31T03:00:00Z', '2027-10-31T00:30:00Z', 2, 'Europe/Berlin', false],
    ] as const)('%s', (_case, now, lastActivity, resetHour, timezone, expected) => {
      vi.setSystemTime(new Date(now));

      expect(isSessionExpired(makeSession(lastActivity), { resetHour, idleMinutes: 0 }, timezone)).toBe(expected);
    });

    it('uses yesterday 4 AM SGT as the boundary before 4 AM SGT', () => {
      vi.setSystemTime(new Date('2026-12-31T19:00:00Z')); // 03:00 SGT

      expect(isSessionExpired(
        makeSession('2026-12-31T14:00:00Z'), // 22:00 SGT previous evening
        SGT_RESET_4AM,
        'Asia/Singapore',
      )).toBe(false);
    });
  });
});
