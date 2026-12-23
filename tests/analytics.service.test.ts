import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AnalyticsService } from '../src/services/analytics.service.js';
import type { PrismaClient } from '../src/utils/prisma-client.js';

vi.mock('../src/utils/logger.js', () => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
}));

describe('AnalyticsService', () => {
  let service: AnalyticsService;
  let mockPrisma: {
    interview: {
      count: ReturnType<typeof vi.fn>;
      findMany: ReturnType<typeof vi.fn>;
      groupBy: ReturnType<typeof vi.fn>;
    };
    analysisReport: {
      count: ReturnType<typeof vi.fn>;
    };
    interviewPlan: {
      findMany: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
    };
  };

  beforeEach(() => {
    mockPrisma = {
      interview: {
        count: vi.fn(),
        findMany: vi.fn(),
        groupBy: vi.fn(),
      },
      analysisReport: {
        count: vi.fn(),
      },
      interviewPlan: {
        findMany: vi.fn(),
        findUnique: vi.fn(),
      },
    };
    service = new AnalyticsService(mockPrisma as unknown as PrismaClient);
    vi.clearAllMocks();
  });

  describe('getKPIs', () => {
    it('should return zeros when no data exists', async () => {
      mockPrisma.interview.count.mockResolvedValue(0);
      mockPrisma.analysisReport.count.mockResolvedValue(0);
      mockPrisma.interview.findMany.mockResolvedValue([]);

      const result = await service.getKPIs();

      expect(result).toEqual({
        totalInterviews: 0,
        completionRate: 0,
        averageDurationMinutes: 0,
        totalReports: 0,
      });
    });

    it('should compute KPIs with data', async () => {
      mockPrisma.interview.count.mockImplementation(
        async (args?: { where?: { status?: string } }) => {
          if (args?.where?.status === 'COMPLETED') return 30;
          return 100;
        }
      );
      mockPrisma.analysisReport.count.mockResolvedValue(50);
      mockPrisma.interview.findMany.mockResolvedValue([]);

      const result = await service.getKPIs();

      expect(result.totalInterviews).toBe(100);
      expect(result.completionRate).toBe(30);
      expect(result.averageDurationMinutes).toBe(0);
      expect(result.totalReports).toBe(50);
    });

    it('should compute average duration from startedAt/completedAt', async () => {
      mockPrisma.interview.count.mockImplementation(
        async (args?: { where?: { status?: string } }) => {
          if (args?.where?.status === 'COMPLETED') return 2;
          return 2;
        }
      );
      mockPrisma.analysisReport.count.mockResolvedValue(1);
      const startDate = new Date('2026-05-24T10:00:00Z');
      const endDate1 = new Date('2026-05-24T10:30:00Z');
      const endDate2 = new Date('2026-05-24T11:00:00Z');
      mockPrisma.interview.findMany.mockResolvedValue([
        { startedAt: startDate, completedAt: endDate1 },
        { startedAt: startDate, completedAt: endDate2 },
      ]);

      const result = await service.getKPIs();

      expect(result.averageDurationMinutes).toBe(45);
      expect(result.completionRate).toBe(100);
    });

    it('should handle completed interviews with null dates', async () => {
      mockPrisma.interview.count.mockImplementation(
        async (args?: { where?: { status?: string } }) => {
          if (args?.where?.status === 'COMPLETED') return 2;
          return 5;
        }
      );
      mockPrisma.analysisReport.count.mockResolvedValue(3);
      mockPrisma.interview.findMany.mockResolvedValue([
        { startedAt: null, completedAt: new Date() },
        { startedAt: new Date(), completedAt: null },
        { startedAt: new Date(), completedAt: new Date() },
      ]);

      const result = await service.getKPIs();

      expect(result.totalInterviews).toBe(5);
      expect(result.completionRate).toBe(40);
      // Only the third row has both timestamps, so it is the only one that may
      // contribute. Counting a blank-timestamp row as an instantaneous interview
      // would pull the mean toward 0; aborting the whole average on the first
      // blank row would also read 0 here, so the next test separates the two.
      expect(result.averageDurationMinutes).toBe(0);
    });

    it('averages only the rows that have both timestamps', async () => {
      mockPrisma.interview.count.mockImplementation(
        async (args?: { where?: { status?: string } }) =>
          args?.where?.status === 'COMPLETED' ? 3 : 3
      );
      mockPrisma.analysisReport.count.mockResolvedValue(0);
      const base = new Date('2026-05-24T10:00:00Z');
      const plus = (mins: number): Date => new Date(base.getTime() + mins * 60_000);
      mockPrisma.interview.findMany.mockResolvedValue([
        { startedAt: null, completedAt: plus(10) },
        { startedAt: base, completedAt: plus(60) },
        { startedAt: base, completedAt: plus(120) },
      ]);

      const result = await service.getKPIs();

      // 60 and 120 minutes: the first row is SKIPPED, not counted as 0 (which
      // would give 60) and not fatal (which would also give 0).
      expect(result.averageDurationMinutes).toBe(90);
    });
  });

  describe('getStatusDistribution', () => {
    it('should return zeros for every status when empty', async () => {
      mockPrisma.interview.groupBy.mockResolvedValue([]);

      const result = await service.getStatusDistribution();

      expect(result).toEqual({
        PENDING: 0,
        ACTIVE: 0,
        WAITING: 0,
        AWAITING_CONSENT: 0,
        COMPLETED: 0,
        CANCELLED: 0,
        INTERRUPTED: 0,
        WITHDRAWN: 0,
      });
    });

    it('should return correct counts for mixed statuses', async () => {
      mockPrisma.interview.groupBy.mockResolvedValue([
        { status: 'PENDING', _count: 5 },
        { status: 'COMPLETED', _count: 10 },
        { status: 'ACTIVE', _count: 3 },
      ]);

      const result = await service.getStatusDistribution();

      expect(result['PENDING']).toBe(5);
      expect(result['COMPLETED']).toBe(10);
      expect(result['ACTIVE']).toBe(3);
      expect(result['WAITING']).toBe(0);
      expect(result['CANCELLED']).toBe(0);
    });

    it('should include all statuses even when some are missing from DB results', async () => {
      mockPrisma.interview.groupBy.mockResolvedValue([{ status: 'CANCELLED', _count: 2 }]);

      const result = await service.getStatusDistribution();

      expect(Object.keys(result)).toHaveLength(8);
      expect(result['CANCELLED']).toBe(2);
      expect(result['PENDING']).toBe(0);
    });
  });

  describe('getPlanCompletionRates', () => {
    it('should return empty array when no plans exist', async () => {
      mockPrisma.interviewPlan.findMany.mockResolvedValue([]);

      const result = await service.getPlanCompletionRates();

      expect(result).toEqual([]);
    });

    it('should compute completion rates for plans with interviews', async () => {
      mockPrisma.interviewPlan.findMany.mockResolvedValue([
        {
          id: 'plan-1',
          name: 'Q2 Survey',
          _count: { interviews: 4 },
          interviews: [
            { status: 'COMPLETED' },
            { status: 'COMPLETED' },
            { status: 'ACTIVE' },
            { status: 'PENDING' },
          ],
        },
        {
          id: 'plan-2',
          name: 'Q1 Survey',
          _count: { interviews: 2 },
          interviews: [{ status: 'COMPLETED' }, { status: 'COMPLETED' }],
        },
      ]);

      const result = await service.getPlanCompletionRates();

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        planId: 'plan-1',
        planName: 'Q2 Survey',
        totalInterviews: 4,
        completedCount: 2,
        completionRate: 50,
      });
      expect(result[1]).toEqual({
        planId: 'plan-2',
        planName: 'Q1 Survey',
        totalInterviews: 2,
        completedCount: 2,
        completionRate: 100,
      });
    });

    it('should handle plans without interviews', async () => {
      mockPrisma.interviewPlan.findMany.mockResolvedValue([
        {
          id: 'plan-empty',
          name: 'Empty Plan',
          _count: { interviews: 0 },
          interviews: [],
        },
      ]);

      const result = await service.getPlanCompletionRates();

      expect(result).toHaveLength(1);
      expect(result[0].completionRate).toBe(0);
      expect(result[0].totalInterviews).toBe(0);
      expect(result[0].completedCount).toBe(0);
    });

    it('should handle plan with mixed completed and non-completed interviews', async () => {
      mockPrisma.interviewPlan.findMany.mockResolvedValue([
        {
          id: 'plan-3',
          name: 'Research',
          _count: { interviews: 3 },
          interviews: [{ status: 'COMPLETED' }, { status: 'WAITING' }, { status: 'CANCELLED' }],
        },
      ]);

      const result = await service.getPlanCompletionRates();

      expect(result[0].completedCount).toBe(1);
      expect(result[0].completionRate).toBe(33);
    });
  });

  describe('getWeeklyTrend', () => {
    it('should return 8 weeks with zero counts when no completed interviews', async () => {
      mockPrisma.interview.findMany.mockResolvedValue([]);

      const result = await service.getWeeklyTrend();

      expect(result).toHaveLength(8);
      for (const entry of result) {
        expect(entry.count).toBe(0);
        expect(entry.week).toMatch(/\d{4}-W\d{2}/);
      }
    });

    it('should group completed interviews by week', async () => {
      const now = new Date();
      const oneWeekAgo = new Date(now);
      oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);
      const twoWeeksAgo = new Date(now);
      twoWeeksAgo.setDate(twoWeeksAgo.getDate() - 14);

      mockPrisma.interview.findMany.mockResolvedValue([
        { completedAt: oneWeekAgo },
        { completedAt: oneWeekAgo },
        { completedAt: twoWeeksAgo },
      ]);

      const result = await service.getWeeklyTrend();

      expect(result).toHaveLength(8);
      const totalCompleted = result.reduce((sum, entry) => sum + entry.count, 0);
      expect(totalCompleted).toBe(3);
    });

    it('should handle interviews with null completedAt', async () => {
      // The undated row comes FIRST on purpose: with it last, a `return` instead
      // of a `continue` would still report the earlier rows' count and survive.
      mockPrisma.interview.findMany.mockResolvedValue([
        { completedAt: null },
        { completedAt: new Date() },
      ]);

      const result = await service.getWeeklyTrend();

      expect(result).toHaveLength(8);
      const totalCompleted = result.reduce((sum, entry) => sum + entry.count, 0);
      expect(totalCompleted).toBe(1);
    });
  });

  describe('getPlanStats', () => {
    it('should return null when plan does not exist', async () => {
      mockPrisma.interviewPlan.findUnique.mockResolvedValue(null);

      const result = await service.getPlanStats('nonexistent-plan');

      expect(result).toBeNull();
    });

    it('should return zeros for plan with no interviews', async () => {
      mockPrisma.interviewPlan.findUnique.mockResolvedValue({
        id: 'plan-1',
        name: 'Empty Plan',
        interviews: [],
      });

      const result = await service.getPlanStats('plan-1');

      expect(result).toEqual({
        planId: 'plan-1',
        planName: 'Empty Plan',
        totalInterviews: 0,
        completedCount: 0,
        completionRate: 0,
        averageDurationMinutes: 0,
        statusDistribution: {
          PENDING: 0,
          ACTIVE: 0,
          WAITING: 0,
          AWAITING_CONSENT: 0,
          COMPLETED: 0,
          CANCELLED: 0,
          INTERRUPTED: 0,
          WITHDRAWN: 0,
        },
      });
    });

    it('should compute per-plan stats with mixed statuses', async () => {
      const start = new Date('2026-05-24T10:00:00Z');
      const end1 = new Date('2026-05-24T10:20:00Z');
      const end2 = new Date('2026-05-24T11:00:00Z');
      mockPrisma.interviewPlan.findUnique.mockResolvedValue({
        id: 'plan-2',
        name: 'Q2 Survey',
        interviews: [
          { status: 'COMPLETED', startedAt: start, completedAt: end1 },
          { status: 'COMPLETED', startedAt: start, completedAt: end2 },
          { status: 'ACTIVE', startedAt: null, completedAt: null },
          { status: 'PENDING', startedAt: null, completedAt: null },
          { status: 'CANCELLED', startedAt: null, completedAt: null },
        ],
      });

      const result = await service.getPlanStats('plan-2');

      expect(result).not.toBeNull();
      expect(result?.planId).toBe('plan-2');
      expect(result?.planName).toBe('Q2 Survey');
      expect(result?.totalInterviews).toBe(5);
      expect(result?.completedCount).toBe(2);
      expect(result?.completionRate).toBe(40);
      expect(result?.averageDurationMinutes).toBe(40); // (20 + 60)/2
      expect(result?.statusDistribution).toEqual({
        PENDING: 1,
        ACTIVE: 1,
        WAITING: 0,
        AWAITING_CONSENT: 0,
        COMPLETED: 2,
        CANCELLED: 1,
        INTERRUPTED: 0,
        WITHDRAWN: 0,
      });
    });

    it('should ignore completed interviews with null timestamps for duration', async () => {
      mockPrisma.interviewPlan.findUnique.mockResolvedValue({
        id: 'plan-3',
        name: 'Partial Data',
        interviews: [
          { status: 'COMPLETED', startedAt: null, completedAt: new Date() },
          { status: 'COMPLETED', startedAt: new Date(), completedAt: null },
        ],
      });

      const result = await service.getPlanStats('plan-3');

      expect(result?.averageDurationMinutes).toBe(0);
      expect(result?.completedCount).toBe(2);
    });
  });

  describe('getDashboardPlanProgress', () => {
    it('should return dashboard progress for plans with interviews', async () => {
      const mockPlans = [
        {
          id: 'plan-1',
          name: '计划A',
          template: { name: '模板X' },
          interviews: [
            { status: 'COMPLETED' },
            { status: 'COMPLETED' },
            { status: 'ACTIVE' },
            { status: 'WAITING' },
            { status: 'CANCELLED' },
          ],
        },
        {
          id: 'plan-2',
          name: '计划B',
          template: { name: '模板Y' },
          interviews: [{ status: 'COMPLETED' }, { status: 'ACTIVE' }, { status: 'ACTIVE' }],
        },
      ];
      mockPrisma.interviewPlan.findMany.mockResolvedValue(mockPlans);

      const result = await service.getDashboardPlanProgress();

      expect(result).toHaveLength(2);
      // Plan A: 5 total, 2 completed, 1 active, 1 pending, 1 cancelled
      expect(result[0]).toMatchObject({
        planId: 'plan-1',
        planName: '计划A',
        templateName: '模板X',
        total: 5,
        completed: 2,
        inProgress: 1,
        waiting: 1,
        notStarted: 0,
        cancelled: 1,
        progressPercentage: 40,
      });
      // Plan B: 3 total, 1 completed, 2 active
      expect(result[1]).toMatchObject({
        planId: 'plan-2',
        planName: '计划B',
        templateName: '模板Y',
        total: 3,
        completed: 1,
        inProgress: 2,
        waiting: 0,
        notStarted: 0,
        cancelled: 0,
        progressPercentage: 33,
      });
    });

    it('should handle plans with no interviews', async () => {
      mockPrisma.interviewPlan.findMany.mockResolvedValue([
        { id: 'plan-empty', name: '空计划', template: null, interviews: [] },
      ]);

      const result = await service.getDashboardPlanProgress();

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        planId: 'plan-empty',
        planName: '空计划',
        templateName: '-',
        total: 0,
        completed: 0,
        inProgress: 0,
        waiting: 0,
        notStarted: 0,
        cancelled: 0,
        progressPercentage: 0,
      });
    });

    it('should handle plan without template', async () => {
      mockPrisma.interviewPlan.findMany.mockResolvedValue([
        { id: 'plan-3', name: '无模板计划', template: null, interviews: [{ status: 'COMPLETED' }] },
      ]);

      const result = await service.getDashboardPlanProgress();

      expect(result[0].templateName).toBe('-');
    });

    it('should handle error gracefully', async () => {
      mockPrisma.interviewPlan.findMany.mockRejectedValue(new Error('DB error'));

      await expect(service.getDashboardPlanProgress()).rejects.toThrow('DB error');
    });
  });

  describe('error handling', () => {
    it('should throw and log error when getKPIs fails', async () => {
      mockPrisma.interview.count.mockRejectedValue(new Error('DB connection failed'));

      await expect(service.getKPIs()).rejects.toThrow('DB connection failed');
    });

    it('should throw and log error when getStatusDistribution fails', async () => {
      mockPrisma.interview.groupBy.mockRejectedValue(new Error('groupBy failed'));

      await expect(service.getStatusDistribution()).rejects.toThrow('groupBy failed');
    });

    it('should throw and log error when getPlanCompletionRates fails', async () => {
      mockPrisma.interviewPlan.findMany.mockRejectedValue(new Error('Plans query failed'));

      await expect(service.getPlanCompletionRates()).rejects.toThrow('Plans query failed');
    });

    it('should throw and log error when getWeeklyTrend fails', async () => {
      mockPrisma.interview.findMany.mockRejectedValue(new Error('Trend query failed'));

      await expect(service.getWeeklyTrend()).rejects.toThrow('Trend query failed');
    });

    it('should handle non-Error rejection in getKPIs catch', async () => {
      mockPrisma.interview.count.mockRejectedValue('String error');

      await expect(service.getKPIs()).rejects.toBe('String error');
    });

    it('should handle non-Error rejection in getStatusDistribution catch', async () => {
      mockPrisma.interview.groupBy.mockRejectedValue({ code: 500 });

      await expect(service.getStatusDistribution()).rejects.toEqual({ code: 500 });
    });

    it('should handle non-Error rejection in getPlanCompletionRates catch', async () => {
      mockPrisma.interviewPlan.findMany.mockRejectedValue(null);

      await expect(service.getPlanCompletionRates()).rejects.toBe(null);
    });

    it('should handle non-Error rejection in getWeeklyTrend catch', async () => {
      mockPrisma.interview.findMany.mockRejectedValue('Network error');

      await expect(service.getWeeklyTrend()).rejects.toBe('Network error');
    });
  });
});
