import type { SessionConfig } from '@agw/types';
import type { SessionRow } from '../db/repositories/session.js';

const MS_PER_MINUTE = 60_000;

/** True for a shared group chat (Telegram group or WhatsApp group), which no single user owns. */
export function isGroupChatId(chatId: string): boolean {
  return chatId.startsWith('telegram:-') || chatId.includes('@g.us');
}
const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE;

/**
 * Offset in ms between wall-clock time in `timezone` and UTC at `at`
 * (e.g. +8h for Asia/Singapore). Falls back to 0 (UTC) on an invalid timezone.
 */
function timezoneOffsetMs(timezone: string, at: number): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
      hourCycle: 'h23',
    }).formatToParts(new Date(at));
    const get = (type: Intl.DateTimeFormatPartTypes): number =>
      Number(parts.find((p) => p.type === type)?.value);
    const wallAsUtc = Date.UTC(
      get('year'), get('month') - 1, get('day'),
      get('hour'), get('minute'), get('second'),
    );
    return wallAsUtc - Math.floor(at / 1000) * 1000;
  } catch {
    return 0;
  }
}

/**
 * Converts a wall-clock time in `timezone` (given as if it were UTC) to a real
 * UTC epoch, resolving each calendar day with its own DST offset.
 *
 * Follows the "compatible" disambiguation used by JavaScript dates: a repeated
 * local time (DST ends) resolves to its first occurrence, and a nonexistent
 * local time (DST starts) moves forward by the length of the gap.
 */
function wallTimeToEpoch(wallAsUtc: number, timezone: string): number {
  const offsetBefore = timezoneOffsetMs(timezone, wallAsUtc - MS_PER_DAY);
  const offsetAfter = timezoneOffsetMs(timezone, wallAsUtc + MS_PER_DAY);
  const candidates = [wallAsUtc - offsetBefore, wallAsUtc - offsetAfter]
    .filter((t) => t + timezoneOffsetMs(timezone, t) === wallAsUtc);
  if (candidates.length > 0) return Math.min(...candidates);
  return wallAsUtc - offsetBefore;
}

/**
 * Most recent instant at which the wall clock in `timezone` read
 * `resetHour`:00, as a real UTC epoch.
 */
function lastResetBoundary(resetHour: number, timezone: string, now: number): number {
  const wallNow = new Date(now + timezoneOffsetMs(timezone, now));
  const year = wallNow.getUTCFullYear();
  const month = wallNow.getUTCMonth();
  const day = wallNow.getUTCDate();
  const today = wallTimeToEpoch(Date.UTC(year, month, day, resetHour), timezone);
  if (today <= now) return today;
  // Date.UTC rolls day 0 back into the previous month.
  return wallTimeToEpoch(Date.UTC(year, month, day - 1, resetHour), timezone);
}

/**
 * Determines if a session should be expired and replaced with a fresh one.
 *
 * Two independent checks (whichever fires first wins):
 * 1. Idle timeout: session has been inactive longer than idleMinutes (0 = disabled)
 * 2. Daily reset: session's last activity was before the most recent resetHour boundary
 *
 * The resetHour boundary is computed in the configured timezone so that
 * "4 AM reset" means 4 AM in the user's timezone, not the server's.
 */
export function isSessionExpired(
  session: SessionRow,
  sessionConfig: SessionConfig,
  timezone = 'UTC',
): boolean {
  const lastActivity = new Date(session.updated_at).getTime();
  if (Number.isNaN(lastActivity)) return false;

  const now = Date.now();

  if (sessionConfig.idleMinutes > 0) {
    const idleMs = sessionConfig.idleMinutes * MS_PER_MINUTE;
    if (now - lastActivity > idleMs) return true;
  }

  // Compute the most recent resetHour boundary in the configured timezone.
  // E.g. timezone=Asia/Singapore, resetHour=4: if it's 5 AM SGT, the boundary
  // is 4 AM SGT today. If it's 3 AM SGT, the boundary is 4 AM SGT yesterday.
  const resetBoundary = lastResetBoundary(sessionConfig.resetHour, timezone, now);

  if (lastActivity < resetBoundary) return true;

  return false;
}
