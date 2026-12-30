import type { DatabaseAdapter } from '../index.js';
import { IMAGE_USAGE_PROVIDER_SUFFIX } from '../../constants.js';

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
  created_at: string;
}

export interface UsageSummary {
  totalInput: number;
  totalOutput: number;
  totalCost: number;
  totalRequests: number;
  byModel: Array<{ model: string; input: number; output: number; cost: number; requests: number }>;
  byDay: Array<{ date: string; input: number; output: number; cost: number; requests: number }>;
  byUser?: Array<{ user_id: string; user_name: string; input: number; output: number; cost: number; requests: number; last_active: string }>;
}

const MS_PER_DAY = 86_400_000;

/** LIKE pattern (used with ESCAPE '\\') matching providers that end with the given suffix, e.g. `:image`. */
export function providerSuffixPattern(suffix: string): string {
  return `%${suffix.replace(/[\\%_]/g, '\\$&')}`;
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
    /** ISO timestamp the cost belongs to; defaults to now. */
    createdAt?: string;
  }): Promise<void> {
    const now = usage.createdAt ?? new Date().toISOString();

    await this.db.run(
      `INSERT INTO usage_records (tenant_id, user_id, session_id, model, provider, input_tokens, output_tokens, cost_usd, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        usage.tenantId,
        usage.userId ?? null,
        usage.sessionId ?? null,
        usage.model,
        usage.provider,
        usage.inputTokens,
        usage.outputTokens,
        usage.costUsd ?? 0,
        now,
      ],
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
    const cutoff = new Date(Date.now() - days * MS_PER_DAY).toISOString();

    const totals = await this.db.get<{
      total_input: number; total_output: number; total_cost: number; total_requests: number;
    }>(
      `SELECT COALESCE(SUM(input_tokens), 0) as total_input,
              COALESCE(SUM(output_tokens), 0) as total_output,
              COALESCE(SUM(cost_usd), 0) as total_cost,
              COUNT(*) as total_requests
       FROM usage_records WHERE tenant_id = ? AND created_at >= ?`,
      [tenantId, cutoff],
    );

    const byModelRows = await this.db.query<{
      model: string; input: number; output: number; cost: number; requests: number;
    }>(
      `SELECT model,
              COALESCE(SUM(input_tokens), 0) as input,
              COALESCE(SUM(output_tokens), 0) as output,
              COALESCE(SUM(cost_usd), 0) as cost,
              COUNT(*) as requests
       FROM usage_records WHERE tenant_id = ? AND created_at >= ?
       GROUP BY model
       ORDER BY cost DESC`,
      [tenantId, cutoff],
    );

    const byDayRows = await this.db.query<{
      date: string; input: number; output: number; cost: number; requests: number;
    }>(
      `SELECT DATE(created_at) as date,
              COALESCE(SUM(input_tokens), 0) as input,
              COALESCE(SUM(output_tokens), 0) as output,
              COALESCE(SUM(cost_usd), 0) as cost,
              COUNT(*) as requests
       FROM usage_records WHERE tenant_id = ? AND created_at >= ?
       GROUP BY DATE(created_at)
       ORDER BY date ASC`,
      [tenantId, cutoff],
    );

    return {
      totalInput: totals?.total_input ?? 0,
      totalOutput: totals?.total_output ?? 0,
      totalCost: totals?.total_cost ?? 0,
      totalRequests: totals?.total_requests ?? 0,
      byModel: byModelRows,
      byDay: byDayRows,
    };
  }

  async summarizeByUser(tenantId: string, userId: string, days = 30): Promise<UsageSummary> {
    const cutoff = new Date(Date.now() - days * MS_PER_DAY).toISOString();

    const totals = await this.db.get<{
      total_input: number; total_output: number; total_cost: number; total_requests: number;
    }>(
      `SELECT COALESCE(SUM(input_tokens), 0) as total_input,
              COALESCE(SUM(output_tokens), 0) as total_output,
              COALESCE(SUM(cost_usd), 0) as total_cost,
              COUNT(*) as total_requests
       FROM usage_records WHERE tenant_id = ? AND user_id = ? AND created_at >= ?`,
      [tenantId, userId, cutoff],
    );

    const byModelRows = await this.db.query<{
      model: string; input: number; output: number; cost: number; requests: number;
    }>(
      `SELECT model,
              COALESCE(SUM(input_tokens), 0) as input,
              COALESCE(SUM(output_tokens), 0) as output,
              COALESCE(SUM(cost_usd), 0) as cost,
              COUNT(*) as requests
       FROM usage_records WHERE tenant_id = ? AND user_id = ? AND created_at >= ?
       GROUP BY model
       ORDER BY cost DESC`,
      [tenantId, userId, cutoff],
    );

    const byDayRows = await this.db.query<{
      date: string; input: number; output: number; cost: number; requests: number;
    }>(
      `SELECT DATE(created_at) as date,
              COALESCE(SUM(input_tokens), 0) as input,
              COALESCE(SUM(output_tokens), 0) as output,
              COALESCE(SUM(cost_usd), 0) as cost,
              COUNT(*) as requests
       FROM usage_records WHERE tenant_id = ? AND user_id = ? AND created_at >= ?
       GROUP BY DATE(created_at)
       ORDER BY date ASC`,
      [tenantId, userId, cutoff],
    );

    return {
      totalInput: totals?.total_input ?? 0,
      totalOutput: totals?.total_output ?? 0,
      totalCost: totals?.total_cost ?? 0,
      totalRequests: totals?.total_requests ?? 0,
      byModel: byModelRows,
      byDay: byDayRows,
    };
  }

  async listBySession(sessionId: string): Promise<Array<{
    model: string; provider: string; input_tokens: number; output_tokens: number; cost_usd: number; created_at: string;
  }>> {
    return this.db.query(
      `SELECT model, provider, input_tokens, output_tokens, cost_usd, created_at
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
    return new Map(rows.map(r => [r.session_id, r.cost]));
  }

  async costByCronJobs(tenantId: string): Promise<Map<string, { totalCost: number; lastRunCost: number; runs: number }>> {
    const rows = await this.db.query<{
      job_id: string; total_cost: number; runs: number; last_run_cost: number;
    }>(
      `SELECT
         REPLACE(s.chat_id, 'cron:', '') as job_id,
         COALESCE(SUM(ur.cost_usd), 0) as total_cost,
         COUNT(DISTINCT s.id) as runs,
         0 as last_run_cost
       FROM usage_records ur
       JOIN sessions s ON ur.session_id = s.id
       WHERE ur.tenant_id = ? AND s.chat_id LIKE 'cron:%'
       GROUP BY s.chat_id`,
      [tenantId],
    );

    const result = new Map<string, { totalCost: number; lastRunCost: number; runs: number }>();
    for (const row of rows) {
      result.set(row.job_id, { totalCost: row.total_cost, lastRunCost: row.last_run_cost, runs: row.runs });
    }
    return result;
  }

  async summarizeAllUsers(tenantId: string, days = 30): Promise<Array<{
    user_id: string; user_name: string; input: number; output: number; cost: number; requests: number; last_active: string;
    byChannel: Array<{ channel: string; cost: number; requests: number }>;
  }>> {
    const cutoff = new Date(Date.now() - days * MS_PER_DAY).toISOString();

    const userRows = await this.db.query<{
      user_id: string; user_name: string; input: number; output: number; cost: number; requests: number; last_active: string;
    }>(
      `SELECT ur.user_id,
              COALESCE(u.name, 'Unknown') as user_name,
              COALESCE(SUM(ur.input_tokens), 0) as input,
              COALESCE(SUM(ur.output_tokens), 0) as output,
              COALESCE(SUM(ur.cost_usd), 0) as cost,
              COUNT(*) as requests,
              MAX(ur.created_at) as last_active
       FROM usage_records ur
       LEFT JOIN users u ON ur.user_id = u.id
       WHERE ur.tenant_id = ? AND ur.created_at >= ? AND ur.user_id IS NOT NULL
       GROUP BY ur.user_id
       ORDER BY cost DESC`,
      [tenantId, cutoff],
    );

    const channelRows = await this.db.query<{
      user_id: string; channel: string; cost: number; requests: number;
    }>(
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
      const list = channelMap.get(row.user_id) ?? [];
      list.push({ channel: row.channel, cost: row.cost, requests: row.requests });
      channelMap.set(row.user_id, list);
    }

    return userRows.map(u => ({
      ...u,
      byChannel: channelMap.get(u.user_id) ?? [],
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
    return row?.cost ?? 0;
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
