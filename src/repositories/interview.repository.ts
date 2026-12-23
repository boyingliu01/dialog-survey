import type { Prisma, PrismaClient } from '../utils/prisma-client.js';
import { summarizeStatusGroups } from './status-counts.js';

const MESSAGES_SELECT = {
  select: { role: true, content: true },
  orderBy: { createdAt: 'asc' },
} as const satisfies Prisma.Interview$messagesArgs;

const BASE_INTERVIEW_SELECT = {
  id: true,
  userId: true,
  status: true,
  planId: true,
} as const satisfies Prisma.InterviewSelect;

export class InterviewRepository {
  constructor(private prisma: PrismaClient) {}

  private findById<S extends Prisma.InterviewSelect>(id: string, select: S) {
    return this.prisma.interview.findUnique({ where: { id }, select });
  }

  async countByStatusForTemplate(templateId: string): Promise<{
    counts: Record<string, number>;
    total: number;
  }> {
    const groups = await this.prisma.interview.groupBy({
      by: ['status'],
      where: { templateId },
      _count: true,
    });
    return summarizeStatusGroups(groups);
  }

  findByPlanId(planId: string) {
    return this.prisma.interview.findMany({
      where: { planId },
      orderBy: { status: 'asc' },
      select: { id: true, userId: true, status: true, completedAt: true },
    });
  }

  findByIdForReport(id: string) {
    return this.prisma.interview.findUnique({
      where: { id },
      select: { id: true, userId: true, status: true, createdAt: true, completedAt: true },
    });
  }

  findByIdForReportPage(id: string) {
    return this.prisma.interview.findUnique({
      where: { id },
      select: { id: true, userId: true, status: true, createdAt: true },
    });
  }

  // ---- Readers migrated verbatim from src/api/admin-templates.ts (REQ-181) ----

  /** GET /admin/content/reports/:interviewId — full detail with template content, messages and responses. */
  findByIdForReportDetail(id: string) {
    return this.findById(id, {
      ...BASE_INTERVIEW_SELECT,
      createdAt: true,
      completedAt: true,
      respondentRating: true,
      template: { select: { content: true } },
      messages: MESSAGES_SELECT,
      responses: {
        select: { questionId: true, content: true, isFollowup: true, followupDepth: true },
        orderBy: { createdAt: 'asc' },
      },
    });
  }

  /** GET /admin/api/reports/:interviewId/download — transcript projection for the Markdown export. */
  findByIdForReportExport(id: string) {
    return this.findById(id, {
      ...BASE_INTERVIEW_SELECT,
      respondentRating: true,
      messages: MESSAGES_SELECT,
    });
  }

  /** GET reports/:interviewId — analysis view with createdAt and messages. */
  findByIdForAnalysisView(id: string) {
    return this.findById(id, {
      ...BASE_INTERVIEW_SELECT,
      createdAt: true,
      messages: MESSAGES_SELECT,
    });
  }
}
