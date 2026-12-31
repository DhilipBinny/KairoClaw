import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createTestDb, type TestDb } from '../../__tests__/test-db.js';
import { UsageRepository } from '../usage.js';
import { usageDays } from '../../../routes/usage.js';

const TENANT = 'test-tenant';
let db: TestDb;
let repo: UsageRepository;

async function spend(cost: number, createdAt: string, extra: { sessionId?: string; userId?: string; model?: string } = {}) {
  await db.run(
    `INSERT INTO usage_records (tenant_id, user_id, session_id, model, provider, input_tokens, output_tokens, cost_usd, created_at)
     VALUES (?, ?, ?, ?, 'anthropic', 100, 10, ?, ?)`,
    [TENANT, extra.userId ?? null, extra.sessionId ?? null, extra.model ?? 'anthropic/claude', cost, createdAt],
  );
}

async function cronRun(sessionId: string, jobId: string, createdAt: string, cost: number) {
  await db.run(`INSERT INTO sessions (id, tenant_id, channel, chat_id, created_at) VALUES (?, ?, 'internal', ?, ?)`,
    [sessionId, TENANT, `cron:${jobId}`, createdAt]);
  await spend(cost, createdAt, { sessionId });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-30T10:00:00.000Z'));
  db = createTestDb();
  repo = new UsageRepository(db as never);
});

afterEach(() => {
  db.close();
  vi.useRealTimers();
});

describe('usage summaries', () => {
  it('groups days as plain YYYY-MM-DD strings', async () => {
    await spend(1, '2026-12-29T23:30:00.000Z');
    await spend(2, '2026-12-30T01:00:00.000Z');
    const summary = await repo.summarizeByTenant(TENANT, 30);
    expect(summary.byDay.map(d => d.date)).toEqual(['2026-12-29', '2026-12-30']);
  });

  it('returns totals as numbers', async () => {
    await spend(1.5, '2026-12-30T01:00:00.000Z');
    const summary = await repo.summarizeByTenant(TENANT, 30);
    expect([summary.totalCost, summary.totalInput, summary.totalRequests]).toEqual([1.5, 100, 1]);
  });

  it('limits a user summary to that user', async () => {
    await db.run(`INSERT INTO users (id, tenant_id, name, role, api_key_hash) VALUES ('u1', ?, 'Ana', 'user', 'h')`, [TENANT]);
    await spend(1, '2026-12-30T01:00:00.000Z', { userId: 'u1' });
    await spend(5, '2026-12-30T01:00:00.000Z');
    const summary = await repo.summarizeByUser(TENANT, 'u1', 30);
    expect(summary.totalCost).toBe(1);
  });

  it('names users in the per-user summary', async () => {
    await db.run(`INSERT INTO users (id, tenant_id, name, role, api_key_hash) VALUES ('u1', ?, 'Ana', 'user', 'h')`, [TENANT]);
    await spend(2, '2026-12-30T01:00:00.000Z', { userId: 'u1' });
    const users = await repo.summarizeAllUsers(TENANT, 30);
    expect(users.map(u => [u.user_name, u.cost])).toEqual([['Ana', 2]]);
  });
});

describe('cron job costs', () => {
  it('reports the latest run cost, not zero', async () => {
    await cronRun('run-1', 'job-1', '2026-12-28T00:00:00.000Z', 0.5);
    await cronRun('run-2', 'job-1', '2026-12-29T00:00:00.000Z', 0.2);
    const costs = await repo.costByCronJobs(TENANT);
    expect(costs.get('job-1')).toEqual({ totalCost: 0.7, lastRunCost: 0.2, runs: 2 });
  });
});

describe('recording usage', () => {
  it('keeps the charge when the session was deleted mid-reply', async () => {
    await repo.record({ tenantId: TENANT, sessionId: 'gone', model: 'm', provider: 'anthropic', inputTokens: 1, outputTokens: 1, costUsd: 0.4 });
    const row = await db.get<{ cost: number; session_id: string | null }>('SELECT cost_usd as cost, session_id FROM usage_records');
    expect(row).toEqual({ cost: 0.4, session_id: null });
  });
});

describe('recording usage for a deleted user', () => {
  it('keeps the charge when the billed user was deleted mid-reply', async () => {
    await repo.record({ tenantId: TENANT, userId: 'deleted-user', model: 'm', provider: 'anthropic', inputTokens: 1, outputTokens: 1, costUsd: 0.3 });
    const row = await db.get<{ cost: number; user_id: string | null }>('SELECT cost_usd as cost, user_id FROM usage_records');
    expect(row).toEqual({ cost: 0.3, user_id: null });
  });
});

describe('cron job costs: refused runs', () => {
  it('counts a refused run and shows its zero cost as the last run', async () => {
    await cronRun('run-1', 'job-2', '2026-12-28T00:00:00.000Z', 0.5);
    await db.run(`INSERT INTO sessions (id, tenant_id, channel, chat_id, created_at) VALUES ('run-2', ?, 'internal', 'cron:job-2', '2026-12-29T00:00:00.000Z')`, [TENANT]);
    const costs = await repo.costByCronJobs(TENANT);
    expect(costs.get('job-2')).toEqual({ totalCost: 0.5, lastRunCost: 0, runs: 2 });
  });
});

describe('usage reporting window', () => {
  it('accepts a whole number of days in range', () => {
    expect(usageDays({ days: '7' })).toBe(7);
  });

  it('falls back to the default for missing, malformed, zero or huge values', () => {
    expect([usageDays({}), usageDays({ days: 'abc' }), usageDays({ days: '0' }), usageDays({ days: '-5' }), usageDays({ days: '100000' })])
      .toEqual([30, 30, 30, 30, 30]);
  });
});

describe('usage operations, cache tokens and unpriced calls', () => {
  it('reports cache totals, unpriced calls and spend by operation', async () => {
    const at = '2026-12-30T09:00:00.000Z';
    await repo.record({ tenantId: TENANT, model: 'm', provider: 'anthropic', inputTokens: 10, outputTokens: 1, costUsd: 0.5, cacheReadTokens: 7, cacheWriteTokens: 2, createdAt: at });
    await repo.record({ tenantId: TENANT, model: 'm', provider: 'anthropic', operation: 'compaction', inputTokens: 10, outputTokens: 1, costUsd: 0.2, createdAt: at });
    await repo.record({ tenantId: TENANT, model: 'x', provider: 'other', inputTokens: 10, outputTokens: 1, priced: false, createdAt: at });

    const summary = await repo.summarizeByTenant(TENANT, 30);

    expect(summary).toMatchObject({ totalCacheRead: 7, totalCacheWrite: 2, unpricedRequests: 1, totalRequests: 3 });
    expect(summary.totalCost).toBeCloseTo(0.7);
    expect(summary.byOperation).toEqual([
      { operation: 'chat', cost: 0.5, requests: 2 },
      { operation: 'compaction', cost: 0.2, requests: 1 },
    ]);
  });

  it('classifies rows imported from a database older than migration 020', async () => {
    await spend(0.1, '2026-12-30T09:00:00.000Z');
    await spend(0, '2026-12-30T09:00:00.000Z');
    await db.run(`INSERT INTO usage_records (tenant_id, model, provider, cost_usd) VALUES (?, 'img', 'openai:image', 0.04)`, [TENANT]);

    await repo.backfillLegacyUsage();

    const rows = await db.query('SELECT operation, priced FROM usage_records ORDER BY id');
    expect(rows).toEqual([
      { operation: 'chat', priced: 1 },
      { operation: 'chat', priced: 0 },
      { operation: 'image', priced: 1 },
    ]);
  });
});

describe('per-model and per-user unpriced calls', () => {
  it('reports cache reads and unpriced calls per model', async () => {
    await repo.record({ tenantId: TENANT, model: 'm', provider: 'anthropic', inputTokens: 10, outputTokens: 1, cacheReadTokens: 4, costUsd: 0.1, createdAt: '2026-12-30T09:00:00.000Z' });
    await repo.record({ tenantId: TENANT, model: 'm', provider: 'anthropic', inputTokens: 10, outputTokens: 1, priced: false, createdAt: '2026-12-30T09:00:00.000Z' });

    const summary = await repo.summarizeByTenant(TENANT, 30);

    expect(summary.byModel[0]).toMatchObject({ model: 'm', requests: 2, cacheRead: 4, unpriced: 1 });
  });

  it('reports unpriced calls per user', async () => {
    await db.run(`INSERT INTO users (id, tenant_id, name, role, api_key_hash) VALUES ('u1', ?, 'Ana', 'user', 'h')`, [TENANT]);
    await repo.record({ tenantId: TENANT, userId: 'u1', model: 'm', provider: 'x', inputTokens: 10, outputTokens: 1, priced: false, createdAt: '2026-12-30T09:00:00.000Z' });

    const users = await repo.summarizeAllUsers(TENANT, 30);

    expect(users[0]).toMatchObject({ user_id: 'u1', unpriced: 1 });
  });
});
