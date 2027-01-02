/**
 * Read-only view of a user's image count for the current UTC day, computed the
 * same way the image_generate daily limit is enforced.
 */
import type { GatewayConfig } from '@agw/types';
import type { DatabaseAdapter } from '../db/index.js';
import { UsageRepository } from '../db/repositories/usage.js';
import { imageGenerationLimits } from './limits.js';
import { imageSpendGuard, type ImageSpendGuard } from './spend-guard.js';

export interface DailyImageUsage {
  /** Images charged to the account today (UTC), including calls still in flight. */
  count: number;
  /** The per-user daily limit in effect now. */
  limit: number;
}

/**
 * The account's image count today against its daily limit. Returns null
 * without an account id, so a missing caller never reads a tenant-wide count.
 */
export async function getDailyImageUsage(
  db: DatabaseAdapter,
  tenantId: string,
  userId: string | undefined,
  config: GatewayConfig | undefined,
  guard: ImageSpendGuard = imageSpendGuard,
): Promise<DailyImageUsage | null> {
  if (!userId) return null;
  const count = await guard.dailyUsage(new UsageRepository(db), tenantId, userId);
  return { count, limit: imageGenerationLimits(config).perUserDailyLimit };
}
