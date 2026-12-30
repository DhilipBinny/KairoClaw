import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GatewayConfig } from '@agw/types';
import { checkBudget } from '../budget.js';
import type { DatabaseAdapter } from '../../db/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NOW = new Date('2026-12-30T10:00:00Z');

let sqlite: Database.Database;
let db: DatabaseAdapter;

function createDb(): void {
  sqlite = new Database(':memory:');
  const dir = path.join(__dirname, '..', '..', 'db', 'migrations', 'sqlite');
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'));
  }
  sqlite.prepare(`INSERT INTO tenants (id, name, slug) VALUES ('t1','Test','test')`).run();
  sqlite.prepare(`INSERT INTO users (id, tenant_id, name, role, active) VALUES ('user-1','t1','U','user',1)`).run();
  db = {
    async run(sql: string, p?: unknown[]) { return sqlite.prepare(sql).run(...(p || [])); },
    async get<T>(sql: string, p?: unknown[]) { return sqlite.prepare(sql).get(...(p || [])) as T; },
    async query<T>(sql: string, p?: unknown[]) { return sqlite.prepare(sql).all(...(p || [])) as T[]; },
  } as unknown as DatabaseAdapter;
}

function spend(costUsd: number, createdAt: string, provider = 'anthropic', userId: string | null = null): void {
  sqlite.prepare(
    `INSERT INTO usage_records (tenant_id, user_id, model, provider, input_tokens, output_tokens, cost_usd, created_at)
     VALUES ('t1', ?, 'm', ?, 1, 1, ?, ?)`,
  ).run(userId, provider, costUsd, createdAt);
}

function makeConfig(budget: Record<string, unknown>, timezone = 'UTC'): GatewayConfig {
  return { agent: { timezone, budget } } as unknown as GatewayConfig;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  createDb();
});

afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
});

describe('chat budget', () => {
  it('allows when no budget is configured', async () => {
    spend(100, '2026-12-30T09:00:00.000Z');
    const result = await checkBudget(db, makeConfig({}), 't1');
    expect(result.allowed).toBe(true);
  });

  it('allows when daily spend is under the cap', async () => {
    spend(3.5, '2026-12-30T09:00:00.000Z');
    const result = await checkBudget(db, makeConfig({ dailyCapUsd: 5 }), 't1');
    expect(result.allowed).toBe(true);
  });

  it('refuses when daily spend reaches the cap and says when it resets', async () => {
    spend(5.01, '2026-12-30T09:00:00.000Z');
    const result = await checkBudget(db, makeConfig({ dailyCapUsd: 5 }), 't1');
    expect(result).toMatchObject({ allowed: false, reason: 'The workspace daily spending limit has been reached. It resets at midnight (UTC).' });
  });

  it('refuses when monthly spend reaches the cap', async () => {
    spend(50.5, '2026-12-02T09:00:00.000Z');
    const result = await checkBudget(db, makeConfig({ monthlyCapUsd: 50 }), 't1');
    expect(result).toMatchObject({ allowed: false, reason: 'The workspace monthly spending limit has been reached. It resets on the 1st (UTC).' });
  });

  it('does not count spend from yesterday against the daily cap', async () => {
    spend(10, '2026-12-29T23:59:00.000Z');
    const result = await checkBudget(db, makeConfig({ dailyCapUsd: 5 }), 't1');
    expect(result.allowed).toBe(true);
  });

  it('counts spend just after local midnight in the agent timezone', async () => {
    // 00:05 on 30 Dec in Singapore is 16:05 UTC on 29 Dec.
    spend(1, '2026-12-29T16:05:00.000Z');
    const result = await checkBudget(db, makeConfig({ dailyCapUsd: 1 }, 'Asia/Singapore'), 't1');
    expect(result).toMatchObject({ allowed: false, dailyUsed: 1 });
  });

  it('does not count spend just before local midnight in the agent timezone', async () => {
    // 23:55 on 29 Dec in Singapore is 15:55 UTC on 29 Dec.
    spend(1, '2026-12-29T15:55:00.000Z');
    const result = await checkBudget(db, makeConfig({ dailyCapUsd: 1 }, 'Asia/Singapore'), 't1');
    expect(result.dailyUsed).toBe(0);
  });

  it('names the agent timezone in the reset message', async () => {
    spend(10, '2026-12-30T09:00:00.000Z');
    const result = await checkBudget(db, makeConfig({ dailyCapUsd: 5 }, 'Asia/Singapore'), 't1');
    expect(result.reason).toContain('midnight (Asia/Singapore)');
  });

  it('does not show spend amounts to the user', async () => {
    spend(5.01, '2026-12-30T09:00:00.000Z');
    const result = await checkBudget(db, makeConfig({ dailyCapUsd: 5 }), 't1');
    expect(result.reason).not.toContain('$');
  });

  it('does not count image generation, which has its own budget', async () => {
    spend(10, '2026-12-30T09:00:00.000Z', 'openai:image');
    const result = await checkBudget(db, makeConfig({ dailyCapUsd: 5 }), 't1');
    expect(result).toMatchObject({ allowed: true, dailyUsed: 0 });
  });

  it('refuses a user who reaches their personal cap while the workspace has room', async () => {
    spend(3, '2026-12-30T09:00:00.000Z', 'anthropic', 'user-1');
    const result = await checkBudget(db, makeConfig({ dailyCapUsd: 10 }), 't1', 'user-1', { budget: { dailyCapUsd: 2 } });
    expect(result.reason).toBe('Your personal daily spending limit has been reached. It resets at midnight (UTC).');
  });

  it('measures the workspace cap against everyone\'s spend, not just the sender\'s', async () => {
    spend(6, '2026-12-30T09:00:00.000Z', 'anthropic', 'user-1');
    spend(6, '2026-12-30T09:00:00.000Z', 'anthropic', null);
    const result = await checkBudget(db, makeConfig({ dailyCapUsd: 10 }), 't1', 'user-1');
    expect(result).toMatchObject({ allowed: false, dailyUsed: 12 });
  });

  it('does not let a larger personal cap raise the workspace cap', async () => {
    spend(6, '2026-12-30T09:00:00.000Z', 'anthropic', 'user-1');
    const result = await checkBudget(db, makeConfig({ dailyCapUsd: 5 }), 't1', 'user-1', { budget: { dailyCapUsd: 50 } });
    expect(result.reason).toContain('The workspace daily');
  });

  it('measures a personal cap against only that user\'s spend', async () => {
    spend(9, '2026-12-30T09:00:00.000Z', 'anthropic', null);
    const result = await checkBudget(db, makeConfig({}), 't1', 'user-1', { budget: { dailyCapUsd: 2 } });
    expect(result.allowed).toBe(true);
  });

  it('applies a per-user cap even when no tenant cap is set', async () => {
    spend(3, '2026-12-30T09:00:00.000Z', 'anthropic', 'user-1');
    const result = await checkBudget(db, makeConfig({}), 't1', 'user-1', { budget: { dailyCapUsd: 2 } });
    expect(result.allowed).toBe(false);
  });

  it('ignores personal caps when there is no account to bill (system jobs, unlinked senders)', async () => {
    spend(3, '2026-12-30T09:00:00.000Z');
    const result = await checkBudget(db, makeConfig({}), 't1', undefined, { budget: { dailyCapUsd: 2 } });
    expect(result.allowed).toBe(true);
  });

  it('checks the daily cap before the monthly cap', async () => {
    spend(100, '2026-12-30T09:00:00.000Z');
    const result = await checkBudget(db, makeConfig({ dailyCapUsd: 5, monthlyCapUsd: 50 }), 't1');
    expect(result.reason).toContain('daily');
  });

  it('returns cost details in the result', async () => {
    spend(3.5, '2026-12-30T09:00:00.000Z');
    spend(21.5, '2026-12-05T09:00:00.000Z');
    const result = await checkBudget(db, makeConfig({ dailyCapUsd: 5, monthlyCapUsd: 50 }), 't1');
    expect(result).toMatchObject({ dailyUsed: 3.5, dailyCap: 5, monthlyUsed: 25, monthlyCap: 50 });
  });

  it('blocks a config that still asks for the removed downgrade mode', async () => {
    spend(10, '2026-12-30T09:00:00.000Z');
    const result = await checkBudget(
      db, makeConfig({ dailyCapUsd: 5, enforcement: 'downgrade', downgradeModel: 'anthropic/claude-haiku-3-5' }), 't1',
    );
    expect(result).toMatchObject({ allowed: false });
    expect(result).not.toHaveProperty('downgradeModel');
  });

  it('blocks a config that still asks for the removed alert-only mode', async () => {
    spend(10, '2026-12-30T09:00:00.000Z');
    const result = await checkBudget(db, makeConfig({ dailyCapUsd: 5, enforcement: 'alert' }), 't1');
    expect(result.allowed).toBe(false);
  });
});
