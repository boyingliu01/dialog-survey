// @no-test-required: covered by tests/template-crud.test.ts, tests/admin-templates.test.ts, tests/template-repository.integration.test.ts and tests/admin-error-branches.test.ts
import type { PrismaClient, Template } from '../utils/prisma-client.js';

/** Interview counts per template usage report. */
export interface InterviewUsage {
  [status: string]: number;
  active: number;
  pending: number;
  waiting: number;
  completed: number;
  cancelled: number;
  total: number;
}

/** Plan counts per template usage report. */
export interface PlanUsage {
  [status: string]: number;
  running: number;
  pending: number;
  ready: number;
  paused: number;
  completed: number;
  total: number;
}

const INTERVIEW_STATUS_BUCKET: Record<string, keyof Omit<InterviewUsage, 'total'>> = {
  ACTIVE: 'active',
  PENDING: 'pending',
  WAITING: 'waiting',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
};

const PLAN_STATUS_BUCKET: Record<string, keyof Omit<PlanUsage, 'total'>> = {
  RUNNING: 'running',
  PENDING: 'pending',
  READY: 'ready',
  PAUSED: 'paused',
  COMPLETED: 'completed',
};

/** Count interview statuses into the usage report shape. */
function tallyInterviewStatuses(groups: Array<{ status: string; _count: number }>): InterviewUsage {
  const usage: InterviewUsage = {
    active: 0,
    pending: 0,
    waiting: 0,
    completed: 0,
    cancelled: 0,
    total: 0,
  };
  for (const group of groups) {
    const bucket = INTERVIEW_STATUS_BUCKET[group.status];
    if (bucket) usage[bucket] = group._count;
  }
  usage.total = totalInterviewUsage(usage);
  return usage;
}

/** Count plan statuses into the usage report shape. */
function tallyPlanStatuses(groups: Array<{ status: string; _count: number }>): PlanUsage {
  const usage: PlanUsage = {
    running: 0,
    pending: 0,
    ready: 0,
    paused: 0,
    completed: 0,
    total: 0,
  };
  for (const group of groups) {
    const bucket = PLAN_STATUS_BUCKET[group.status];
    if (bucket) usage[bucket] = group._count;
  }
  usage.total = usage.running + usage.pending + usage.ready + usage.paused + usage.completed;
  return usage;
}

/** Total interviews of every status. */
function totalInterviewUsage(usage: InterviewUsage): number {
  return usage.active + usage.pending + usage.waiting + usage.completed + usage.cancelled;
}

/** Interviews still in flight, which are the ones that block deleting a template. */
function totalActiveInterviewUsage(usage: InterviewUsage): number {
  return usage.active + usage.pending + usage.waiting;
}

/** Plans that would block deleting a template (completed ones do not). */
function totalActivePlanUsage(usage: PlanUsage): number {
  return usage.running + usage.pending + usage.ready + usage.paused;
}

/**
 * Read/report queries over templates, plans and interviews.
 *
 * Extracted from `TemplateRepository` so the CRUD class stays focused on template
 * writes. Callers reach this class through `TemplateRepository.usage` rather than
 * delegating wrappers, which would keep the method count unchanged.
 */
export class TemplateUsageRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findAllForAdminTree() {
    return this.prisma.template.findMany({
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        description: true,
        status: true,
        version: true,
        createdAt: true,
        _count: { select: { interviewPlans: true, interviews: true } },
        interviewPlans: {
          orderBy: { createdAt: 'desc' },
          take: 20,
          select: {
            id: true,
            name: true,
            description: true,
            status: true,
            sentCount: true,
            createdAt: true,
            inviteeData: true,
            _count: { select: { interviews: true } },
            interviews: {
              orderBy: { createdAt: 'desc' },
              take: 15,
              select: { id: true, userId: true, status: true, completedAt: true },
            },
          },
        },
      },
    });
  }

  async findAllForSelect(): Promise<Array<{ id: string; name: string }>> {
    return this.prisma.template.findMany({
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
    });
  }

  async findByIdWithCounts(id: string) {
    return this.prisma.template.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        description: true,
        status: true,
        version: true,
        createdAt: true,
        updatedAt: true,
        content: true,
        _count: { select: { interviewPlans: true, interviews: true } },
      },
    });
  }

  async findAllPaginated(
    page: number,
    limit: number
  ): Promise<{ items: Template[]; total: number; page: number; limit: number }> {
    const [items, total] = await Promise.all([
      this.prisma.template.findMany({
        orderBy: { updatedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.template.count(),
    ]);

    return { items, total, page, limit };
  }

  async getUsageStats(templateId: string): Promise<{
    templateId: string;
    templateName: string;
    interviews: InterviewUsage;
    plans: PlanUsage;
    reportCount: number;
    safeToDelete: boolean;
  }> {
    const [template, interviewGroups, planGroups, reportCount] = await Promise.all([
      this.prisma.template.findUnique({
        where: { id: templateId },
        select: { name: true },
      }),
      this.prisma.interview.groupBy({
        by: ['status'],
        where: { templateId },
        _count: true,
      }),
      this.prisma.interviewPlan.groupBy({
        by: ['status'],
        where: { templateId },
        _count: true,
      }),
      this.prisma.batchAnalysisReport.count({ where: { templateId } }),
    ]);

    if (!template) {
      throw new Error('Template not found');
    }

    const interviews = tallyInterviewStatuses(interviewGroups);
    const plans = tallyPlanStatuses(planGroups);

    return {
      templateId,
      templateName: template.name,
      interviews,
      plans,
      reportCount,
      safeToDelete:
        totalActiveInterviewUsage(interviews) === 0 && totalActivePlanUsage(plans) === 0,
    };
  }
}

/** Factory so the owning repository never instantiates a dependency directly. */
export function createTemplateUsageRepository(prisma: PrismaClient): TemplateUsageRepository {
  return new TemplateUsageRepository(prisma);
}
