import { describe, expect, it } from 'vitest';
import { AnalyticsService, STRATEGY_LABELS } from '../src/services/analytics.service.js';
import type { PrismaClient } from '../src/utils/prisma-client.js';

function serviceWithGroupBy(rows: Array<{ strategy: number | null; _count: { _all: number } }>) {
  const groupBy = async () => rows;
  return new AnalyticsService({
    response: { groupBy },
  } as unknown as PrismaClient);
}

describe('M1a strategy distribution (AC-M1-04)', () => {
  it('returns ten ascending entries with integer-rounded percentages over valid strategies only', async () => {
    const service = serviceWithGroupBy([
      { strategy: 1, _count: { _all: 1 } },
      { strategy: 2, _count: { _all: 2 } },
      { strategy: 3, _count: { _all: 3 } },
      { strategy: 0, _count: { _all: 9 } },
      { strategy: 11, _count: { _all: 8 } },
      { strategy: null, _count: { _all: 7 } },
    ]);

    const result = await service.getStrategyDistribution();

    expect(result).toHaveLength(10);
    expect(result.map((entry) => entry.strategy)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(result[0]).toEqual({ strategy: 1, count: 1, percentage: 17 });
    expect(result[1]).toEqual({ strategy: 2, count: 2, percentage: 33 });
    expect(result[2]).toEqual({ strategy: 3, count: 3, percentage: 50 });
    expect(result[3]).toEqual({ strategy: 4, count: 0, percentage: 0 });
  });

  it('returns ten zero entries when there are no valid responses', async () => {
    const service = serviceWithGroupBy([]);
    const result = await service.getStrategyDistribution();
    expect(result).toHaveLength(10);
    expect(result.every((entry) => entry.count === 0 && entry.percentage === 0)).toBe(true);
  });

  it('exposes the ten canonical Chinese labels', () => {
    expect(Object.keys(STRATEGY_LABELS)).toHaveLength(10);
    expect(STRATEGY_LABELS[1]).toBe('认真回答');
    expect(STRATEGY_LABELS[10]).toBe('已答 / 前提已锁定');
  });
});
