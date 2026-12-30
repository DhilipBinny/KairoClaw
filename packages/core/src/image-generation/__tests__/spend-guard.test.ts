import { describe, it, expect } from 'vitest';
import { ImageSpendGuard, startOfUtcDay, startOfUtcMonth, type UsageTotalsReader } from '../spend-guard.js';

const NOW = new Date('2026-12-30T15:20:00Z');
const LIMITS = { monthlyCapUsd: 1, perUserDailyLimit: 2 };

function usage(monthCost: number, userCountToday: number): UsageTotalsReader {
  return {
    async totalsByProviderSuffixSince(_t, _s, _since, userId) {
      return userId ? { cost: 0, count: userCountToday } : { cost: monthCost, count: 0 };
    },
  };
}

describe('ImageSpendGuard', () => {
  it('allows a call that fits under the monthly cap and daily limit', async () => {
    const guard = new ImageSpendGuard(() => NOW);
    const result = await guard.reserve(usage(0.5, 0), 't1', 'u1', 0.4, LIMITS);
    expect(result.ok).toBe(true);
  });

  it('refuses a call that would exceed the monthly cap', async () => {
    const guard = new ImageSpendGuard(() => NOW);
    const result = await guard.reserve(usage(0.9, 0), 't1', 'u1', 0.2, LIMITS);
    expect(result).toMatchObject({ ok: false, reason: 'monthly_cap' });
  });

  it('refuses a user who reached the daily limit', async () => {
    const guard = new ImageSpendGuard(() => NOW);
    const result = await guard.reserve(usage(0, 2), 't1', 'u1', 0.01, LIMITS);
    expect(result).toMatchObject({ ok: false, reason: 'daily_limit' });
  });

  it('counts calls still in flight against the cap', async () => {
    const guard = new ImageSpendGuard(() => NOW);
    await guard.reserve(usage(0, 0), 't1', 'u1', 0.6, LIMITS);
    const second = await guard.reserve(usage(0, 0), 't1', 'u2', 0.6, LIMITS);
    expect(second).toMatchObject({ ok: false, reason: 'monthly_cap' });
  });

  it('frees the budget when a reservation is released', async () => {
    const guard = new ImageSpendGuard(() => NOW);
    const first = await guard.reserve(usage(0, 0), 't1', 'u1', 0.6, LIMITS);
    guard.release((first as { reservation: Parameters<ImageSpendGuard['release']>[0] }).reservation);
    const second = await guard.reserve(usage(0, 0), 't1', 'u2', 0.6, LIMITS);
    expect(second.ok).toBe(true);
  });

  it('blocks everything when the monthly cap is zero', async () => {
    const guard = new ImageSpendGuard(() => NOW);
    const result = await guard.reserve(usage(0, 0), 't1', 'u1', 0.01, { monthlyCapUsd: 0, perUserDailyLimit: 5 });
    expect(result).toMatchObject({ ok: false, reason: 'monthly_cap' });
  });

  it('keeps tenants separate', async () => {
    const guard = new ImageSpendGuard(() => NOW);
    await guard.reserve(usage(0, 0), 't1', 'u1', 0.9, LIMITS);
    const other = await guard.reserve(usage(0, 0), 't2', 'u1', 0.9, LIMITS);
    expect(other.ok).toBe(true);
  });
});

describe('UTC period starts', () => {
  it('returns the first instant of the month and day in UTC', () => {
    expect([startOfUtcMonth(NOW), startOfUtcDay(NOW)]).toEqual(['2026-12-01T00:00:00.000Z', '2026-12-30T00:00:00.000Z']);
  });
});
