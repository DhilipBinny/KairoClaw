import type { FastifyPluginAsync } from 'fastify';
import { UsageRepository } from '../db/repositories/usage.js';
import { requireRole } from '../auth/middleware.js';
import { getDb, getTenantId } from './utils.js';
import { USAGE_DAYS_DEFAULT, USAGE_DAYS_MAX } from '../constants.js';

/** Reporting window from the `days` query value: a whole number from 1 to USAGE_DAYS_MAX, else the default. */
export function usageDays(query: unknown): number {
  const raw = (query as Record<string, unknown> | undefined)?.days;
  const days = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : USAGE_DAYS_DEFAULT;
  return days >= 1 && days <= USAGE_DAYS_MAX ? days : USAGE_DAYS_DEFAULT;
}

export const registerUsageRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/v1/admin/usage', { preHandler: [requireRole('admin')] }, async (request) => {
    const db = getDb(request);
    const tenantId = getTenantId(request);
    const days = usageDays(request.query);
    const repo = new UsageRepository(db);

    const summary = await repo.summarizeByTenant(tenantId, days);
    const byUser = await repo.summarizeAllUsers(tenantId, days);

    return { ...summary, byUser };
  });

  app.get('/api/v1/my/usage', async (request) => {
    const db = getDb(request);
    const tenantId = getTenantId(request);
    const userId = request.user?.id;
    if (!userId) return { totalInput: 0, totalOutput: 0, totalCost: 0, totalRequests: 0, byModel: [], byDay: [] };
    const days = usageDays(request.query);
    const repo = new UsageRepository(db);
    return await repo.summarizeByUser(tenantId, userId, days);
  });
};
