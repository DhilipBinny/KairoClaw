/**
 * Chat spending limits. When the tenant's (or user's) daily or monthly spend
 * reaches its cap, new messages are refused until the period resets in the
 * agent's timezone.
 */
import type { GatewayConfig } from '@agw/types';
import type { DatabaseAdapter } from '../db/index.js';
import { UsageRepository } from '../db/repositories/usage.js';
import { createModuleLogger } from '../observability/logger.js';

const log = createModuleLogger('system');

export interface BudgetCheckResult {
  allowed: boolean;
  /** User-facing explanation when not allowed, including when the limit resets. */
  reason?: string;
  dailyUsed?: number;
  dailyCap?: number;
  monthlyUsed?: number;
  monthlyCap?: number;
}

interface BudgetCaps {
  dailyCapUsd: number;
  monthlyCapUsd: number;
}

function positiveNumber(value: unknown): number {
  return typeof value === 'number' && value > 0 ? value : 0;
}

/** Tenant caps from config, overridden per user by a positive value in their settings. */
function getBudgetCaps(config: GatewayConfig, userSettings?: Record<string, unknown>): BudgetCaps {
  const agentBudget = ((config.agent as { budget?: Record<string, unknown> } | undefined)?.budget) ?? {};
  const caps: BudgetCaps = {
    dailyCapUsd: positiveNumber(agentBudget.dailyCapUsd),
    monthlyCapUsd: positiveNumber(agentBudget.monthlyCapUsd),
  };
  const userBudget = userSettings?.budget;
  if (userBudget && typeof userBudget === 'object') {
    const override = userBudget as Record<string, unknown>;
    caps.dailyCapUsd = positiveNumber(override.dailyCapUsd) || caps.dailyCapUsd;
    caps.monthlyCapUsd = positiveNumber(override.monthlyCapUsd) || caps.monthlyCapUsd;
  }
  return caps;
}

export async function checkBudget(
  db: DatabaseAdapter,
  config: GatewayConfig,
  tenantId: string,
  userId?: string,
  userSettings?: Record<string, unknown>,
): Promise<BudgetCheckResult> {
  // A personal cap can only be measured against that user's own spend.
  const caps = getBudgetCaps(config, userId ? userSettings : undefined);
  if (caps.dailyCapUsd === 0 && caps.monthlyCapUsd === 0) return { allowed: true };

  const timezone = config.agent?.timezone || 'UTC';
  const usageRepo = new UsageRepository(db);
  const dailyUsed = caps.dailyCapUsd > 0 ? await usageRepo.getTodayChatCost(tenantId, timezone, userId) : 0;
  const monthlyUsed = caps.monthlyCapUsd > 0 ? await usageRepo.getMonthChatCost(tenantId, timezone, userId) : 0;
  const result: BudgetCheckResult = {
    allowed: true,
    dailyUsed,
    dailyCap: caps.dailyCapUsd,
    monthlyUsed,
    monthlyCap: caps.monthlyCapUsd,
  };

  if (caps.dailyCapUsd > 0 && dailyUsed >= caps.dailyCapUsd) {
    result.allowed = false;
    result.reason = `The daily spending limit has been reached. It resets at midnight (${timezone}).`;
  } else if (caps.monthlyCapUsd > 0 && monthlyUsed >= caps.monthlyCapUsd) {
    result.allowed = false;
    result.reason = `The monthly spending limit has been reached. It resets on the 1st (${timezone}).`;
  }

  if (!result.allowed) {
    log.warn({ userId, tenantId, dailyUsed, dailyCap: caps.dailyCapUsd, monthlyUsed, monthlyCap: caps.monthlyCapUsd }, 'Budget limit reached');
  }
  return result;
}
