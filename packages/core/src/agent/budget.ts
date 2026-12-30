/**
 * Chat spending limits, in two independent levels that must both pass:
 * - Workspace limits (Settings): everyone's chat spend combined.
 * - Personal limits (a user's settings): that user's own chat spend.
 * When a limit is reached, new messages are refused until the period resets
 * in the agent's timezone. A personal limit never raises the workspace limit.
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

type BudgetScope = 'workspace' | 'personal';

function positiveNumber(value: unknown): number {
  return typeof value === 'number' && value > 0 ? value : 0;
}

function capsFrom(source: unknown): BudgetCaps {
  const record = source && typeof source === 'object' ? source as Record<string, unknown> : {};
  return { dailyCapUsd: positiveNumber(record.dailyCapUsd), monthlyCapUsd: positiveNumber(record.monthlyCapUsd) };
}

function hasCap(caps: BudgetCaps): boolean {
  return caps.dailyCapUsd > 0 || caps.monthlyCapUsd > 0;
}

function limitReason(scope: BudgetScope, period: 'daily' | 'monthly', timezone: string): string {
  const whose = scope === 'workspace' ? 'The workspace' : 'Your personal';
  const resets = period === 'daily' ? `at midnight (${timezone})` : `on the 1st (${timezone})`;
  return `${whose} ${period} spending limit has been reached. It resets ${resets}.`;
}

/** Check one level of caps against the matching spend (everyone, or one user). */
async function checkLevel(
  repo: UsageRepository, scope: BudgetScope, caps: BudgetCaps, tenantId: string, timezone: string, userId?: string,
): Promise<BudgetCheckResult> {
  const dailyUsed = caps.dailyCapUsd > 0 ? await repo.getTodayChatCost(tenantId, timezone, userId) : 0;
  const monthlyUsed = caps.monthlyCapUsd > 0 ? await repo.getMonthChatCost(tenantId, timezone, userId) : 0;
  const result: BudgetCheckResult = {
    allowed: true, dailyUsed, dailyCap: caps.dailyCapUsd, monthlyUsed, monthlyCap: caps.monthlyCapUsd,
  };
  if (caps.dailyCapUsd > 0 && dailyUsed >= caps.dailyCapUsd) {
    result.allowed = false;
    result.reason = limitReason(scope, 'daily', timezone);
  } else if (caps.monthlyCapUsd > 0 && monthlyUsed >= caps.monthlyCapUsd) {
    result.allowed = false;
    result.reason = limitReason(scope, 'monthly', timezone);
  }
  if (!result.allowed) {
    log.warn({ scope, userId, tenantId, dailyUsed, dailyCap: caps.dailyCapUsd, monthlyUsed, monthlyCap: caps.monthlyCapUsd }, 'Budget limit reached');
  }
  return result;
}

/**
 * @param userId        account the spend is billed to (also the sender in group chats); none for system or unlinked senders
 * @param userSettings  that account's settings, which may hold personal caps
 */
export async function checkBudget(
  db: DatabaseAdapter,
  config: GatewayConfig,
  tenantId: string,
  userId?: string,
  userSettings?: Record<string, unknown>,
): Promise<BudgetCheckResult> {
  const workspaceCaps = capsFrom((config.agent as { budget?: unknown } | undefined)?.budget);
  // A personal cap can only be measured against that user's own spend.
  const personalCaps = userId ? capsFrom(userSettings?.budget) : capsFrom(undefined);
  const timezone = config.agent?.timezone || 'UTC';
  const repo = new UsageRepository(db);

  let result: BudgetCheckResult = { allowed: true };
  if (hasCap(workspaceCaps)) {
    result = await checkLevel(repo, 'workspace', workspaceCaps, tenantId, timezone);
    if (!result.allowed) return result;
  }
  if (hasCap(personalCaps)) {
    result = await checkLevel(repo, 'personal', personalCaps, tenantId, timezone, userId);
  }
  return result;
}
