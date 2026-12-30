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

  it('stops counting a stuck reservation once its month is over', async () => {
    let now = new Date('2026-12-31T23:00:00Z');
    const guard = new ImageSpendGuard(() => now);
    const first = await guard.reserve(usage(0, 0), 't1', 'u1', 0.6, LIMITS);
    await guard.settle((first as { reservation: Parameters<ImageSpendGuard['release']>[0] }).reservation, async () => {
      throw new Error('database unavailable');
    });
    now = new Date('2027-01-01T01:00:00Z');
    const nextMonth = await guard.reserve(usage(0, 0), 't1', 'u2', 0.6, LIMITS);
    expect(nextMonth.ok).toBe(true);
  });

  it('keeps tenants separate', async () => {
    const guard = new ImageSpendGuard(() => NOW);
    await guard.reserve(usage(0, 0), 't1', 'u1', 0.9, LIMITS);
    const other = await guard.reserve(usage(0, 0), 't2', 'u1', 0.9, LIMITS);
    expect(other.ok).toBe(true);
  });
  it('does not admit a call whose check overlaps another call settling', async () => {
    const guard = new ImageSpendGuard(() => NOW);
    const ledger = { cost: 0 };
    let openGate!: () => void;
    const gate = new Promise<void>(resolve => { openGate = resolve; });
    const instant: UsageTotalsReader = { async totalsByProviderSuffixSince() { return { cost: ledger.cost, count: 0 }; } };
    const delayed: UsageTotalsReader = {
      async totalsByProviderSuffixSince() { const snapshot = ledger.cost; await gate; return { cost: snapshot, count: 0 }; },
    };
    const first = await guard.reserve(instant, 't1', undefined, 0.06, { monthlyCapUsd: 0.1, perUserDailyLimit: 10 });
    const second = guard.reserve(delayed, 't1', undefined, 0.06, { monthlyCapUsd: 0.1, perUserDailyLimit: 10 });
    const settled = guard.settle((first as { reservation: Parameters<ImageSpendGuard['release']>[0] }).reservation, async () => {
      ledger.cost += 0.06;
    });
    openGate();
    expect(await second).toMatchObject({ ok: false, reason: 'monthly_cap' });
    expect(await settled).toBe(true);
  });

  it('keeps a reservation counted when its cost cannot be written', async () => {
    const guard = new ImageSpendGuard(() => NOW);
    const first = await guard.reserve(usage(0, 0), 't1', 'u1', 0.6, LIMITS);
    const recorded = await guard.settle((first as { reservation: Parameters<ImageSpendGuard['release']>[0] }).reservation, async () => {
      throw new Error('database unavailable');
    });
    const second = await guard.reserve(usage(0, 0), 't1', 'u2', 0.6, LIMITS);
    expect(recorded).toBe(false);
    expect(second).toMatchObject({ ok: false, reason: 'monthly_cap' });
  });
});

describe('UTC period starts', () => {
  it('returns the first instant of the month and day in UTC', () => {
    expect([startOfUtcMonth(NOW), startOfUtcDay(NOW)]).toEqual(['2026-12-01T00:00:00.000Z', '2026-12-30T00:00:00.000Z']);
  });

});
