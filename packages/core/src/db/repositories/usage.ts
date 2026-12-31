import type { TokenRates, UsageOperation } from '@agw/types';
import type { DatabaseAdapter } from '../index.js';
import { CRON_CHAT_PREFIX, FREE_USAGE_PROVIDERS, IMAGE_USAGE_PROVIDER_SUFFIX, type UsageOutcome } from '../../constants.js';

export interface UsageRow {
  id: string;
  tenant_id: string;
  user_id: string | null;
  session_id: string | null;
  model: string;
  provider: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  operation: UsageOperation;
  cache_read_tokens: number;
  cache_write_tokens: number;
  priced: number;
  outcome: UsageOutcome;
  created_at: string;
}

export interface UsageSummary {
  totalInput: number;
  totalOutput: number;
  totalCost: number;
  totalRequests: number;
  totalCacheRead: number;
  totalCacheWrite: number;
  /** Calls whose cost is unknown (counted in requests, not in cost). */
  unpricedRequests: number;
  byOperation: Array<{ operation: string; cost: number; requests: number }>;
  byModel: Array<{ model: string; input: number; output: number; cost: number; requests: number; cacheRead: number; unpriced: number }>;
  byDay: Array<{ date: string; input: number; output: number; cost: number; requests: number }>;
  byUser?: Array<{ user_id: string; user_name: string; input: number; output: number; cost: number; requests: number; last_active: string }>;
}

const MS_PER_DAY = 86_400_000;
/** Prices are per million tokens. */
const TOKENS_PER_PRICE_UNIT = 1_000_000;
/** Image calls are priced per image when they run and are never re-priced from tokens. */
const IMAGE_OPERATION: UsageOperation = 'image';
/** Upper bound on distinct models listed as unpriced. */
const UNPRICED_MODELS_LIMIT = 200;

/** LIKE pattern (used with ESCAPE '\\') matching providers that end with the given suffix, e.g. `:image`. */
export function providerSuffixPattern(suffix: string): string {
  return `%${suffix.replace(/[\\%_]/g, '\\$&')}`;
}

/**
 * Read summed usage columns as numbers. PostgreSQL returns SUM/COUNT of
 * integers as strings, which would otherwise concatenate instead of add.
 */
function usageTotals(row: Record<string, unknown> | undefined): { input: number; output: number; cost: number; requests: number } {
  return {
    input: Number(row?.input ?? 0),
    output: Number(row?.output ?? 0),
    cost: Number(row?.cost ?? 0),
    requests: Number(row?.requests ?? 0),
  };
}

export class UsageRepository {
  constructor(private db: DatabaseAdapter) {}

  async record(usage: {
    tenantId: string;
    userId?: string;
    sessionId?: string;
    model: string;
    provider: string;
    inputTokens: number;
    outputTokens: number;
    costUsd?: number;
    /** What the call paid for; defaults to chat. */
    operation?: UsageOperation;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    /** False when the cost is unknown; costUsd is then stored as 0. */
    priced?: boolean;
    outcome?: UsageOutcome;
    /** ISO timestamp the cost belongs to; defaults to now. */
    createdAt?: string;
  }): Promise<void> {
    const now = usage.createdAt ?? new Date().toISOString();

    // The session or user may have been deleted while the reply was generating;
    // the charge is kept without the dangling reference (sub-select yields NULL).
    await this.db.run(
      `INSERT INTO usage_records (tenant_id, user_id, session_id, model, provider, input_tokens, output_tokens, cost_usd,
         operation, cache_read_tokens, cache_write_tokens, priced, outcome, created_at)
       VALUES (?, (SELECT id FROM users WHERE id = ?), (SELECT id FROM sessions WHERE id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        usage.tenantId,
        usage.userId ?? null,
        usage.sessionId ?? null,
        usage.model,
        usage.provider,
        usage.inputTokens,
        usage.outputTokens,
        usage.costUsd ?? 0,
        usage.operation ?? 'chat',
        usage.cacheReadTokens ?? 0,
        usage.cacheWriteTokens ?? 0,
        usage.priced === false ? 0 : 1,
        usage.outcome ?? 'success',
        now,
      ],
    );
  }

  /**
   * Classify usage rows copied from a database older than migration 020, which
   * arrive with the column defaults: mark image rows and $0 chat rows from
   * paid providers as unpriced, as the migration does for existing rows.
   */
  async backfillLegacyUsage(): Promise<void> {
    await this.db.run(
      `UPDATE usage_records SET operation = 'image' WHERE provider LIKE ? ESCAPE '\\'`,
      [providerSuffixPattern(IMAGE_USAGE_PROVIDER_SUFFIX)],
    );
    const free = FREE_USAGE_PROVIDERS.map(() => '?').join(', ');
    await this.db.run(
      `UPDATE usage_records SET priced = 0
       WHERE operation = 'chat' AND COALESCE(cost_usd, 0) = 0 AND provider NOT IN (${free})`,
      [...FREE_USAGE_PROVIDERS],
    );
  }

  /**
   * Cost and record count since a timestamp for providers whose name ends with
   * `providerSuffix` (e.g. ":image"), optionally for one user. Used for spend caps.
   */
  async totalsByProviderSuffixSince(
    tenantId: string,
    providerSuffix: string,
    sinceIso: string,
    userId?: string,
  ): Promise<{ cost: number; count: number }> {
    const pattern = providerSuffixPattern(providerSuffix);
    const userClause = userId ? ' AND user_id = ?' : '';
    const params: unknown[] = [tenantId, sinceIso, pattern];
    if (userId) params.push(userId);
    const row = await this.db.get<{ cost: number; count: number }>(
      `SELECT COALESCE(SUM(cost_usd), 0) as cost, COUNT(*) as count
       FROM usage_records
       WHERE tenant_id = ? AND created_at >= ? AND provider LIKE ? ESCAPE '\\'${userClause}`,
      params,
    );
    return { cost: Number(row?.cost ?? 0), count: Number(row?.count ?? 0) };
  }

  async summarizeByTenant(tenantId: string, days = 30): Promise<UsageSummary> {
    return this.summarize(tenantId, days);
  }

  async summarizeByUser(tenantId: string, userId: string, days = 30): Promise<UsageSummary> {
    return this.summarize(tenantId, days, userId);
  }

  /** Totals, per-model and per-day (UTC) usage for a tenant, optionally one user. */
  private async summarize(tenantId: string, days: number, userId?: string): Promise<UsageSummary> {
    const cutoff = new Date(Date.now() - days * MS_PER_DAY).toISOString();
    const where = `tenant_id = ? AND created_at >= ?${userId ? ' AND user_id = ?' : ''}`;
    const params: unknown[] = userId ? [tenantId, cutoff, userId] : [tenantId, cutoff];
    const sums = `COALESCE(SUM(input_tokens), 0) as input,
              COALESCE(SUM(output_tokens), 0) as output,
              COALESCE(SUM(cost_usd), 0) as cost,
              COUNT(*) as requests`;

    const totals = await this.db.get<Record<string, unknown>>(
      `SELECT ${sums},
              COALESCE(SUM(cache_read_tokens), 0) as cache_read,
              COALESCE(SUM(cache_write_tokens), 0) as cache_write,
              COALESCE(SUM(1 - priced), 0) as unpriced
       FROM usage_records WHERE ${where}`,
      params,
    );
    const byOperation = await this.db.query<Record<string, unknown>>(
      `SELECT operation, ${sums} FROM usage_records WHERE ${where} GROUP BY operation ORDER BY cost DESC`,
      params,
    );
    const byModel = await this.db.query<Record<string, unknown>>(
      `SELECT model, ${sums},
              COALESCE(SUM(cache_read_tokens), 0) as cache_read,
              COALESCE(SUM(1 - priced), 0) as unpriced
       FROM usage_records WHERE ${where} GROUP BY model ORDER BY cost DESC`,
      params,
    );
    // created_at is ISO-8601 text on both databases, so its first 10 characters
    // are the UTC date as a plain string (DATE() returns a Date object on PostgreSQL).
    const byDay = await this.db.query<Record<string, unknown>>(
      `SELECT SUBSTR(created_at, 1, 10) as date, ${sums} FROM usage_records WHERE ${where}
       GROUP BY SUBSTR(created_at, 1, 10) ORDER BY date ASC`,
      params,
    );

    const t = usageTotals(totals);
    return {
      totalInput: t.input,
      totalOutput: t.output,
      totalCost: t.cost,
      totalRequests: t.requests,
      totalCacheRead: Number(totals?.cache_read ?? 0),
      totalCacheWrite: Number(totals?.cache_write ?? 0),
      unpricedRequests: Number(totals?.unpriced ?? 0),
      byOperation: byOperation.map(r => {
        const o = usageTotals(r);
        return { operation: String(r.operation), cost: o.cost, requests: o.requests };
      }),
      byModel: byModel.map(r => ({
        model: String(r.model), ...usageTotals(r), cacheRead: Number(r.cache_read ?? 0), unpriced: Number(r.unpriced ?? 0),
      })),
      byDay: byDay.map(r => ({ date: String(r.date), ...usageTotals(r) })),
    };
  }

  /**
   * Models with chat calls recorded without a cost, most calls first, and how
   * many of those calls have token counts (only those can ever be priced).
   */
  async unpricedModels(tenantId: string): Promise<Array<{ model: string; provider: string; requests: number; withTokens: number }>> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT model, MIN(provider) as provider, COUNT(*) as requests,
              SUM(CASE WHEN input_tokens > 0 OR output_tokens > 0 THEN 1 ELSE 0 END) as with_tokens
       FROM usage_records
       WHERE tenant_id = ? AND priced = 0 AND operation <> ?
       GROUP BY model ORDER BY requests DESC, model ASC LIMIT ?`,
      [tenantId, IMAGE_OPERATION, UNPRICED_MODELS_LIMIT],
    );
    return rows.map(r => ({
      model: String(r.model), provider: String(r.provider), requests: Number(r.requests), withTokens: Number(r.with_tokens ?? 0),
    }));
  }

  /**
   * Price a model's unpriced chat calls from their stored token counts
   * (input_tokens is the total input, cache tokens included). Calls without
   * token counts stay unpriced. Returns how many calls were priced.
   */
  async priceUnpricedCalls(tenantId: string, model: string, rates: Required<TokenRates>): Promise<number> {
    const result = await this.db.run(
      `UPDATE usage_records
       SET cost_usd = ((input_tokens - cache_read_tokens - cache_write_tokens) * CAST(? AS DOUBLE PRECISION)
                       + cache_read_tokens * CAST(? AS DOUBLE PRECISION)
                       + cache_write_tokens * CAST(? AS DOUBLE PRECISION)
                       + output_tokens * CAST(? AS DOUBLE PRECISION)) / ${TOKENS_PER_PRICE_UNIT},
           priced = 1
       WHERE tenant_id = ? AND model = ? AND priced = 0 AND operation <> ?
         AND (input_tokens > 0 OR output_tokens > 0)`,
      [rates.input, rates.cacheRead, rates.cacheWrite, rates.output, tenantId, model, IMAGE_OPERATION],
    );
    return result.changes;
  }

  async listBySession(sessionId: string): Promise<Array<Pick<UsageRow,
    'model' | 'provider' | 'input_tokens' | 'output_tokens' | 'cost_usd' | 'operation' | 'cache_read_tokens'
    | 'cache_write_tokens' | 'priced' | 'outcome' | 'created_at'>>> {
    return this.db.query(
      `SELECT model, provider, input_tokens, output_tokens, cost_usd, operation, cache_read_tokens,
              cache_write_tokens, priced, outcome, created_at
       FROM usage_records WHERE session_id = ?
       ORDER BY created_at ASC`,
      [sessionId],
    );
  }

  async costBySessionIds(sessionIds: string[]): Promise<Map<string, number>> {
    if (sessionIds.length === 0) return new Map();
    const placeholders = sessionIds.map(() => '?').join(',');
    const rows = await this.db.query<{ session_id: string; cost: number }>(
      `SELECT session_id, COALESCE(SUM(cost_usd), 0) as cost
       FROM usage_records WHERE session_id IN (${placeholders})
       GROUP BY session_id`,
      sessionIds,
    );
    return new Map(rows.map(r => [r.session_id, Number(r.cost)]));
  }

  /**
   * Lifetime cost, number of runs and the latest run's cost for each cron job.
   * Every run gets a fresh `cron:<id>` session, so sessions are runs (including
   * ones that were refused or failed and cost nothing).
   */
  async costByCronJobs(tenantId: string): Promise<Map<string, { totalCost: number; lastRunCost: number; runs: number }>> {
    const pattern = `${CRON_CHAT_PREFIX}%`;
    const totals = await this.db.query<Record<string, unknown>>(
      `SELECT s.chat_id, COALESCE(SUM(ur.cost_usd), 0) as total_cost, COUNT(DISTINCT s.id) as runs
       FROM sessions s
       LEFT JOIN usage_records ur ON ur.session_id = s.id
       WHERE s.tenant_id = ? AND s.chat_id LIKE ?
       GROUP BY s.chat_id`,
      [tenantId, pattern],
    );
    // Latest run per job: one grouped pass, then a join on (chat_id, created_at)
    // served by idx_sessions_tenant_chat_created.
    const lastRuns = await this.db.query<Record<string, unknown>>(
      `SELECT s.chat_id, COALESCE(SUM(ur.cost_usd), 0) as cost
       FROM (SELECT chat_id, MAX(created_at) as last_at FROM sessions
             WHERE tenant_id = ? AND chat_id LIKE ? GROUP BY chat_id) latest
       JOIN sessions s ON s.tenant_id = ? AND s.chat_id = latest.chat_id AND s.created_at = latest.last_at
       LEFT JOIN usage_records ur ON ur.session_id = s.id
       GROUP BY s.chat_id`,
      [tenantId, pattern, tenantId],
    );
    const lastCost = new Map(lastRuns.map(r => [String(r.chat_id), Number(r.cost)]));

    const result = new Map<string, { totalCost: number; lastRunCost: number; runs: number }>();
    for (const row of totals) {
      const chatId = String(row.chat_id);
      result.set(chatId.slice(CRON_CHAT_PREFIX.length), {
        totalCost: Number(row.total_cost),
        lastRunCost: lastCost.get(chatId) ?? 0,
        runs: Number(row.runs),
      });
    }
    return result;
  }

  async summarizeAllUsers(tenantId: string, days = 30): Promise<Array<{
    user_id: string; user_name: string; input: number; output: number; cost: number; requests: number; last_active: string;
    unpriced: number;
    byChannel: Array<{ channel: string; cost: number; requests: number }>;
  }>> {
    const cutoff = new Date(Date.now() - days * MS_PER_DAY).toISOString();

    const userRows = await this.db.query<Record<string, unknown>>(
      `SELECT ur.user_id,
              COALESCE(u.name, 'Unknown') as user_name,
              COALESCE(SUM(ur.input_tokens), 0) as input,
              COALESCE(SUM(ur.output_tokens), 0) as output,
              COALESCE(SUM(ur.cost_usd), 0) as cost,
              COUNT(*) as requests,
              COALESCE(SUM(1 - ur.priced), 0) as unpriced,
              MAX(ur.created_at) as last_active
       FROM usage_records ur
       LEFT JOIN users u ON ur.user_id = u.id
       WHERE ur.tenant_id = ? AND ur.created_at >= ? AND ur.user_id IS NOT NULL
       GROUP BY ur.user_id, u.name
       ORDER BY cost DESC`,
      [tenantId, cutoff],
    );

    const channelRows = await this.db.query<Record<string, unknown>>(
      `SELECT ur.user_id,
              COALESCE(s.channel, 'unknown') as channel,
              COALESCE(SUM(ur.cost_usd), 0) as cost,
              COUNT(*) as requests
       FROM usage_records ur
       LEFT JOIN sessions s ON ur.session_id = s.id
       WHERE ur.tenant_id = ? AND ur.created_at >= ? AND ur.user_id IS NOT NULL
       GROUP BY ur.user_id, s.channel
       ORDER BY cost DESC`,
      [tenantId, cutoff],
    );

    const channelMap = new Map<string, Array<{ channel: string; cost: number; requests: number }>>();
    for (const row of channelRows) {
      const userId = String(row.user_id);
      const { cost, requests } = usageTotals(row);
      const list = channelMap.get(userId) ?? [];
      list.push({ channel: String(row.channel), cost, requests });
      channelMap.set(userId, list);
    }

    return userRows.map(row => ({
      user_id: String(row.user_id),
      user_name: String(row.user_name),
      ...usageTotals(row),
      last_active: String(row.last_active),
      unpriced: Number(row.unpriced ?? 0),
      byChannel: channelMap.get(String(row.user_id)) ?? [],
    }));
  }

  /** Chat spend since local midnight in `timezone` (image generation has its own budget and is excluded). */
  async getTodayChatCost(tenantId: string, timezone: string, userId?: string): Promise<number> {
    return this.chatCostSince(tenantId, startOfLocalDayUtc(timezone), userId);
  }

  /** Chat spend since the 1st of the month in `timezone` (image generation excluded). */
  async getMonthChatCost(tenantId: string, timezone: string, userId?: string): Promise<number> {
    return this.chatCostSince(tenantId, startOfLocalMonthUtc(timezone), userId);
  }

  private async chatCostSince(tenantId: string, sinceIso: string, userId?: string): Promise<number> {
    const params: unknown[] = [tenantId, sinceIso, providerSuffixPattern(IMAGE_USAGE_PROVIDER_SUFFIX)];
    let userClause = '';
    if (userId) {
      userClause = ' AND user_id = ?';
      params.push(userId);
    }
    const row = await this.db.get<{ cost: number }>(
      `SELECT COALESCE(SUM(cost_usd), 0) as cost FROM usage_records
       WHERE tenant_id = ? AND created_at >= ? AND provider NOT LIKE ? ESCAPE '\\'${userClause}`,
      params,
    );
    return Number(row?.cost ?? 0);
  }
}

/** Calendar date and time of an instant as seen in `timezone`. */
function zonedParts(instant: Date, timezone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(instant);
  const get = (type: string): number => Number(parts.find(p => p.type === type)?.value ?? 0);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

/** Offset of `timezone` from UTC at `instant`, in milliseconds. */
function zoneOffsetMs(instant: Date, timezone: string): number {
  const p = zonedParts(instant, timezone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/**
 * UTC instant (ISO) of local midnight on the given calendar date in `timezone`.
 * The offset is re-read at the candidate instant so days that start or end a
 * daylight-saving change land on the right hour.
 */
function localMidnightUtc(timezone: string, year: number, month: number, day: number): string {
  const wallClock = Date.UTC(year, month - 1, day);
  const firstGuess = wallClock - zoneOffsetMs(new Date(wallClock), timezone);
  let start = wallClock - zoneOffsetMs(new Date(firstGuess), timezone);
  // Where clocks jump forward at midnight, 00:00 does not exist and the day
  // starts at the first instant that falls on it (e.g. 01:00).
  for (let step = 0; step < MAX_DST_GAP_HOURS && startsBefore(new Date(start), timezone, year, month, day); step++) {
    start += HOUR_MS;
  }
  return new Date(start).toISOString();
}

const HOUR_MS = 3_600_000;
/** Largest forward clock jump to step over (real zones jump at most 1–2 hours). */
const MAX_DST_GAP_HOURS = 3;

/** True when `instant` falls on a local calendar date earlier than the given one. */
function startsBefore(instant: Date, timezone: string, year: number, month: number, day: number): boolean {
  const p = zonedParts(instant, timezone);
  return Date.UTC(p.year, p.month - 1, p.day) < Date.UTC(year, month - 1, day);
}

export function startOfLocalDayUtc(timezone: string, now: Date = new Date()): string {
  const p = zonedParts(now, timezone);
  return localMidnightUtc(timezone, p.year, p.month, p.day);
}

export function startOfLocalMonthUtc(timezone: string, now: Date = new Date()): string {
  const p = zonedParts(now, timezone);
  return localMidnightUtc(timezone, p.year, p.month, 1);
}
