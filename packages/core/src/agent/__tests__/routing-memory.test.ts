import { describe, it, expect } from 'vitest';
import { RoutingTierMemory, routingMemoryKey } from '../routing-memory.js';

const T0 = 1_000_000;

describe('RoutingTierMemory', () => {
  it('returns the tier of the last completed turn', () => {
    const memory = new RoutingTierMemory(10, 60_000);

    memory.set('a', 'powerful', T0);

    expect(memory.get('a', T0 + 1_000)).toBe('powerful');
  });

  it('forgets a tier older than the TTL', () => {
    const memory = new RoutingTierMemory(10, 60_000);
    memory.set('a', 'powerful', T0);

    expect(memory.get('a', T0 + 60_001)).toBeUndefined();
  });

  it('lets a later fast turn replace a higher tier', () => {
    const memory = new RoutingTierMemory(10, 60_000);
    memory.set('a', 'powerful', T0);

    memory.set('a', 'fast', T0 + 1);

    expect(memory.get('a', T0 + 2)).toBe('fast');
  });

  it('clears the entry for a forced turn instead of remembering it', () => {
    const memory = new RoutingTierMemory(10, 60_000);
    memory.set('a', 'powerful', T0);

    memory.set('a', 'forced', T0 + 1);

    expect(memory.get('a', T0 + 2)).toBeUndefined();
  });

  it('drops the stalest session when over capacity', () => {
    const memory = new RoutingTierMemory(2, 60_000);
    memory.set('a', 'powerful', T0);
    memory.set('b', 'standard', T0 + 1);

    memory.set('c', 'powerful', T0 + 2);

    expect([memory.get('a', T0 + 3), memory.get('b', T0 + 3), memory.get('c', T0 + 3), memory.size]).toEqual([undefined, 'standard', 'powerful', 2]);
  });

  it('keeps sessions in different tenants apart', () => {
    const memory = new RoutingTierMemory(10, 60_000);

    memory.set(routingMemoryKey('tenant-1', 's1'), 'powerful', T0);

    expect(memory.get(routingMemoryKey('tenant-2', 's1'), T0 + 1)).toBeUndefined();
  });
});
