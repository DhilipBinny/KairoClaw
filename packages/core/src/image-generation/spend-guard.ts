/**
 * Spending limits for image generation: a tenant-wide monthly USD cap and a
 * per-user daily image count, both measured from usage_records (UTC periods).
 *
 * Calls in flight are held as in-memory reservations so two concurrent requests
 * cannot both slip under the cap. Reservations are per process; a second app
 * instance on the same database could overshoot by its own in-flight calls.
 */
import type { ImageGenerationToolConfig } from '@agw/types';

/** usage_records.provider for image calls is `<provider>:image`, keeping them apart from chat usage. */
export const IMAGE_USAGE_PROVIDER_SUFFIX = ':image';

export interface UsageTotalsReader {
  totalsByProviderSuffixSince(
    tenantId: string, providerSuffix: string, sinceIso: string, userId?: string,
  ): Promise<{ cost: number; count: number }>;
}

export interface SpendReservation {
  readonly tenantId: string;
  readonly userKey: string;
  readonly estimateUsd: number;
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

export class ImageSpendGuard {
  private readonly pendingUsd = new Map<string, number>();
  private readonly pendingCount = new Map<string, number>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async reserve(
    usage: UsageTotalsReader,
    tenantId: string,
    userId: string | undefined,
    estimateUsd: number,
    limits: Pick<ImageGenerationToolConfig, 'monthlyCapUsd' | 'perUserDailyLimit'>,
  ): Promise<ReserveResult> {
    const now = this.now();
    const userKey = `${tenantId}:${userId ?? ''}`;
    const [month, today] = await Promise.all([
      usage.totalsByProviderSuffixSince(tenantId, IMAGE_USAGE_PROVIDER_SUFFIX, startOfUtcMonth(now)),
      userId
        ? usage.totalsByProviderSuffixSince(tenantId, IMAGE_USAGE_PROVIDER_SUFFIX, startOfUtcDay(now), userId)
        : Promise.resolve({ cost: 0, count: 0 }),
    ]);

    const committedUsd = month.cost + (this.pendingUsd.get(tenantId) ?? 0);
    if (committedUsd + estimateUsd > limits.monthlyCapUsd) {
      return { ok: false, reason: 'monthly_cap', message: 'The monthly image generation budget has been reached. Ask an admin to raise it.' };
    }
    const userCount = today.count + (this.pendingCount.get(userKey) ?? 0);
    if (userId && userCount >= limits.perUserDailyLimit) {
      return { ok: false, reason: 'daily_limit', message: 'You have reached your daily image limit. Try again tomorrow.' };
    }

    this.pendingUsd.set(tenantId, (this.pendingUsd.get(tenantId) ?? 0) + estimateUsd);
    this.pendingCount.set(userKey, (this.pendingCount.get(userKey) ?? 0) + 1);
    return { ok: true, reservation: { tenantId, userKey, estimateUsd } };
  }

  /** Drop a reservation once its usage is recorded or the call failed. Safe to call once per reservation. */
  release(reservation: SpendReservation): void {
    const usd = (this.pendingUsd.get(reservation.tenantId) ?? 0) - reservation.estimateUsd;
    if (usd > 0) this.pendingUsd.set(reservation.tenantId, usd);
    else this.pendingUsd.delete(reservation.tenantId);
    const count = (this.pendingCount.get(reservation.userKey) ?? 0) - 1;
    if (count > 0) this.pendingCount.set(reservation.userKey, count);
    else this.pendingCount.delete(reservation.userKey);
  }
}
