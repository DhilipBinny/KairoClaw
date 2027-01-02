/**
 * Spending limits for image generation: a tenant-wide monthly USD cap and a
 * per-user daily image count, both measured from usage_records (UTC periods).
 *
 * Calls in flight are held as in-memory reservations. Checking a new call and
 * settling a finished one (writing its cost, then dropping its reservation) run
 * one at a time per tenant, so a check never sees a call in neither place.
 * A reservation whose cost could not be written stays counted for the rest of
 * its UTC month (and, for the daily limit, its UTC day) or until restart.
 *
 * Reservations are per process: a second app instance on the same database
 * could overshoot by its own in-flight calls.
 */
import type { ImageGenerationToolConfig } from '@agw/types';
import { IMAGE_USAGE_PROVIDER_SUFFIX } from '../constants.js';

export { IMAGE_USAGE_PROVIDER_SUFFIX };

export interface UsageTotalsReader {
  totalsByProviderSuffixSince(
    tenantId: string, providerSuffix: string, sinceIso: string, userId?: string,
  ): Promise<{ cost: number; count: number }>;
}

export interface SpendReservation {
  readonly tenantId: string;
  /** Pending-spend bucket: tenant and UTC month. */
  readonly monthKey: string;
  /** Pending-count bucket: tenant, user and UTC day. */
  readonly dayKey: string;
  readonly estimateUsd: number;
  /**
   * When the call was admitted (ISO). Its cost is recorded with this time, so a
   * call admitted before midnight UTC counts in the period that admitted it.
   */
  readonly admittedAt: string;
}

export type ReserveResult =
  | { ok: true; reservation: SpendReservation }
  | { ok: false; reason: 'monthly_cap' | 'daily_limit'; message: string };

export function startOfUtcMonth(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

export function startOfUtcDay(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}

/** Pending-count bucket for a tenant, user and UTC day. */
function dailyBucketKey(tenantId: string, userId: string | undefined, dayStart: string): string {
  return `${tenantId}|${userId ?? ''}|${dayStart}`;
}

export class ImageSpendGuard {
  private readonly pendingUsd = new Map<string, number>();
  private readonly pendingCount = new Map<string, number>();
  private readonly locks = new Map<string, Promise<void>>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  /** Run fn after every earlier locked call for this tenant has finished. */
  private async withTenantLock<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(tenantId) ?? Promise.resolve();
    let unlock!: () => void;
    const mine = new Promise<void>(resolve => { unlock = resolve; });
    const tail = previous.then(() => mine);
    this.locks.set(tenantId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      unlock();
      if (this.locks.get(tenantId) === tail) this.locks.delete(tenantId);
    }
  }

  /**
   * Admit a call if the monthly cap and (for a user with an account) the daily
   * limit leave room for its estimate. `userId` undefined skips the daily limit.
   */
  reserve(
    usage: UsageTotalsReader,
    tenantId: string,
    userId: string | undefined,
    estimateUsd: number,
    limits: Pick<ImageGenerationToolConfig, 'monthlyCapUsd' | 'perUserDailyLimit'>,
  ): Promise<ReserveResult> {
    return this.withTenantLock(tenantId, () => this.check(usage, tenantId, userId, estimateUsd, limits));
  }

  private async check(
    usage: UsageTotalsReader,
    tenantId: string,
    userId: string | undefined,
    estimateUsd: number,
    limits: Pick<ImageGenerationToolConfig, 'monthlyCapUsd' | 'perUserDailyLimit'>,
  ): Promise<ReserveResult> {
    const now = this.now();
    const monthStart = startOfUtcMonth(now);
    const dayStart = startOfUtcDay(now);
    const monthKey = `${tenantId}|${monthStart}`;
    const dayKey = dailyBucketKey(tenantId, userId, dayStart);
    this.pruneExpired(tenantId, monthStart, dayStart);
    const [month, userCount] = await Promise.all([
      usage.totalsByProviderSuffixSince(tenantId, IMAGE_USAGE_PROVIDER_SUFFIX, monthStart),
      userId ? this.countToday(usage, tenantId, userId, dayStart) : Promise.resolve(0),
    ]);

    const committedUsd = month.cost + (this.pendingUsd.get(monthKey) ?? 0);
    if (committedUsd + estimateUsd > limits.monthlyCapUsd) {
      return { ok: false, reason: 'monthly_cap', message: 'The monthly image generation budget has been reached. Ask an admin to raise it.' };
    }
    if (userId && userCount >= limits.perUserDailyLimit) {
      return { ok: false, reason: 'daily_limit', message: 'You have reached your daily image limit. Try again tomorrow.' };
    }

    this.pendingUsd.set(monthKey, (this.pendingUsd.get(monthKey) ?? 0) + estimateUsd);
    this.pendingCount.set(dayKey, (this.pendingCount.get(dayKey) ?? 0) + 1);
    return { ok: true, reservation: { tenantId, monthKey, dayKey, estimateUsd, admittedAt: now.toISOString() } };
  }

  /**
   * The user's image count for the current UTC day exactly as the daily limit
   * sees it: recorded images plus calls still in flight and failed-record holds.
   * Reads only; reserves and releases nothing.
   */
  dailyUsage(usage: UsageTotalsReader, tenantId: string, userId: string): Promise<number> {
    if (!userId) return Promise.resolve(0);
    return this.withTenantLock(tenantId, () => this.countToday(usage, tenantId, userId, startOfUtcDay(this.now())));
  }

  /** Recorded plus pending images for the user since dayStart. Caller holds the tenant lock. */
  private async countToday(usage: UsageTotalsReader, tenantId: string, userId: string, dayStart: string): Promise<number> {
    const today = await usage.totalsByProviderSuffixSince(tenantId, IMAGE_USAGE_PROVIDER_SUFFIX, dayStart, userId);
    return today.count + (this.pendingCount.get(dailyBucketKey(tenantId, userId, dayStart)) ?? 0);
  }

  /**
   * Drop this tenant's buckets from earlier periods. Calls still running from
   * those periods record their cost in their own period, so they no longer
   * affect the current limits.
   */
  private pruneExpired(tenantId: string, monthStart: string, dayStart: string): void {
    const prefix = `${tenantId}|`;
    for (const key of this.pendingUsd.keys()) {
      if (key.startsWith(prefix) && !key.endsWith(`|${monthStart}`)) this.pendingUsd.delete(key);
    }
    for (const key of this.pendingCount.keys()) {
      if (key.startsWith(prefix) && !key.endsWith(`|${dayStart}`)) this.pendingCount.delete(key);
    }
  }

  /**
   * Write the call's cost and drop its reservation in one step. If the write
   * fails, the reservation is kept so the money still counts against the limits.
   * Returns whether the cost was written.
   */
  settle(reservation: SpendReservation, record: () => Promise<void>): Promise<boolean> {
    return this.withTenantLock(reservation.tenantId, async () => {
      try {
        await record();
      } catch {
        return false;
      }
      this.release(reservation);
      return true;
    });
  }

  /** Drop a reservation for a call that was definitely not charged. Call at most once per reservation. */
  release(reservation: SpendReservation): void {
    const usd = (this.pendingUsd.get(reservation.monthKey) ?? 0) - reservation.estimateUsd;
    if (usd > 0) this.pendingUsd.set(reservation.monthKey, usd);
    else this.pendingUsd.delete(reservation.monthKey);
    const count = (this.pendingCount.get(reservation.dayKey) ?? 0) - 1;
    if (count > 0) this.pendingCount.set(reservation.dayKey, count);
    else this.pendingCount.delete(reservation.dayKey);
  }
}

/** One guard per process so every image call and every usage read share the in-flight reservations. */
export const imageSpendGuard = new ImageSpendGuard();
