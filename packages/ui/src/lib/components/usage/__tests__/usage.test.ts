import { describe, it, expect } from 'vitest';
import { formatImagesToday, type UsageSummary } from '../usage.js';

const EMPTY: UsageSummary = {
  totalInput: 0, totalOutput: 0, totalCost: 0, totalRequests: 0, totalCacheRead: 0, totalCacheWrite: 0,
  unpricedRequests: 0, byOperation: [], byModel: [], byDay: [],
};

describe('formatImagesToday', () => {
  it('shows the count for a period with no requests', () => {
    expect(formatImagesToday({ ...EMPTY, imagesToday: { count: 0, limit: 25 } })).toBe('0/25');
  });

  it('shows a count above a lowered limit unchanged', () => {
    expect(formatImagesToday({ ...EMPTY, imagesToday: { count: 4, limit: 2 } })).toBe('4/2');
  });

  it('shows nothing for a response from an older server', () => {
    expect(formatImagesToday(EMPTY)).toBeNull();
  });

  it('shows nothing before usage has loaded', () => {
    expect(formatImagesToday(null)).toBeNull();
  });
});
