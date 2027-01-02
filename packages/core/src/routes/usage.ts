import type { FastifyPluginAsync } from 'fastify';
import { UsageRepository } from '../db/repositories/usage.js';
import { requireRole } from '../auth/middleware.js';
import { getConfig, getDb, getTenantId } from './utils.js';
import type { AuditService } from '../security/audit.js';
import { priceUnpricedUsage } from '../usage/repricing.js';
import { getDailyImageUsage, type DailyImageUsage } from '../image-generation/daily-usage.js';
import type { DatabaseAdapter } from '../db/index.js';
import type { GatewayConfig } from '@agw/types';
import { createModuleLogger } from '../observability/logger.js';

const log = createModuleLogger('usage');
import { USAGE_DAYS_DEFAULT, USAGE_DAYS_MAX } from '../constants.js';

/** Reporting window from the `days` query value: a whole number from 1 to USAGE_DAYS_MAX, else the default. */
export function usageDays(query: unknown): number {
  const raw = (query as Record<string, unknown> | undefined)?.days;
  const days = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : USAGE_DAYS_DEFAULT;
  return days >= 1 && days <= USAGE_DAYS_MAX ? days : USAGE_DAYS_DEFAULT;
}

/** Today's image count for the account, or null (field omitted) if it cannot be read. */
async function readImagesToday(
  db: DatabaseAdapter, tenantId: string, userId: string, config: GatewayConfig,
): Promise<DailyImageUsage | null> {
  try {
    return await getDailyImageUsage(db, tenantId, userId, config);
  } catch (e: unknown) {
    log.error({ err: e instanceof Error ? e.message : String(e) }, 'Failed to read today\'s image usage');
    return null;
  }
}

export const registerUsageRoutes: FastifyPluginAsync<{ auditService?: AuditService }> = async (app, opts) => {
  app.get('/api/v1/admin/usage', { preHandler: [requireRole('admin')] }, async (request) => {
    const db = getDb(request);
    const tenantId = getTenantId(request);
    const days = usageDays(request.query);
    const repo = new UsageRepository(db);

    const summary = await repo.summarizeByTenant(tenantId, days);
    const byUser = await repo.summarizeAllUsers(tenantId, days);

    return { ...summary, byUser };
  });

  // Give unpriced calls a cost at the current prices (an estimate for past calls).
  app.post('/api/v1/admin/usage/price-unpriced', { preHandler: [requireRole('admin')] }, async (request) => {
    const tenantId = getTenantId(request);
    const result = await priceUnpricedUsage(new UsageRepository(getDb(request)), getConfig(request), tenantId);
    try {
      await opts.auditService?.log({
        tenantId,
        userId: request.user?.id,
        action: 'usage.price_unpriced',
        details: { priced: result.priced, remaining: result.remaining },
      });
    } catch (e: unknown) {
      log.warn({ err: e instanceof Error ? e.message : String(e) }, 'Failed to audit usage repricing');
    }
    return result;
  });

  app.get('/api/v1/my/usage', async (request) => {
    const db = getDb(request);
    const tenantId = getTenantId(request);
    const userId = request.user?.id;
    if (!userId) return {
      totalInput: 0, totalOutput: 0, totalCost: 0, totalRequests: 0, totalCacheRead: 0, totalCacheWrite: 0,
      unpricedRequests: 0, byOperation: [], byModel: [], byDay: [],
    };
    const days = usageDays(request.query);
    const [summary, imagesToday] = await Promise.all([
      new UsageRepository(db).summarizeByUser(tenantId, userId, days),
      readImagesToday(db, tenantId, userId, getConfig(request)),
    ]);
    return imagesToday ? { ...summary, imagesToday } : summary;
  });
};
