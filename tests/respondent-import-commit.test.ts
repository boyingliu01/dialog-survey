import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InterviewPlanService } from '../src/services/interview-plan.service.js';
import type { PrismaClient } from '../src/utils/prisma-client.js';
import { getSharedTestPrisma } from './helpers/create-test-prisma.js';

let prisma: PrismaClient;
let service: InterviewPlanService;
let templateId: string;
let planId: string;

beforeAll(async () => {
  prisma = await getSharedTestPrisma();
  service = new InterviewPlanService(prisma);
  const template = await prisma.template.create({
    data: {
      name: 'Respondent Import Commit Template',
      content: JSON.stringify({ questions: ['Q1'] }),
    },
  });
  templateId = template.id;
  const plan = await prisma.interviewPlan.create({
    data: { templateId, name: 'Respondent Import Commit Plan', status: 'PENDING', inviteeData: [] },
  });
  planId = plan.id;
});

afterAll(async () => {
  const interviews = await prisma.interview.findMany({ where: { planId } });
  await prisma.response.deleteMany({ where: { interviewId: { in: interviews.map((i) => i.id) } } });
  await prisma.message.deleteMany({ where: { interviewId: { in: interviews.map((i) => i.id) } } });
  await prisma.interview.deleteMany({ where: { planId } });
  await prisma.auditLog.deleteMany({ where: { entityType: 'InterviewPlan', entityId: planId } });
  await prisma.interviewPlan.deleteMany({ where: { id: planId } });
  await prisma.template.deleteMany({ where: { id: templateId } });
  await prisma.$disconnect();
});

describe('atomic respondent import', () => {
  it('does not create duplicate members under concurrent imports and keeps inviteeData minimal', async () => {
    const userId = `u-concurrent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const [a, b] = await Promise.all([
      service.importMembers(planId, [{ userId, dingtalkName: '张三' }]),
      service.importMembers(planId, [{ userId, dingtalkName: '张三' }]),
    ]);
    expect(a.imported + b.imported).toBe(1);
    expect(a.skipped + b.skipped).toBe(1);
    const rows = await prisma.interview.findMany({ where: { planId, userId } });
    expect(rows).toHaveLength(1);
    const plan = await prisma.interviewPlan.findUnique({ where: { id: planId } });
    const invitees = plan?.inviteeData as Array<Record<string, unknown>>;
    const entry = invitees.find((e) => e['userId'] === userId);
    expect(Object.keys(entry ?? {}).sort()).toEqual(['name', 'userId']);
    expect(entry).toEqual({ userId, name: '张三' });

    const again = await service.importMembers(planId, [{ userId, dingtalkName: '张三' }]);
    expect(again).toEqual({ imported: 0, skipped: 1, interviewIds: [] });
  });

  it('preserves both batches when two concurrent imports add disjoint users', async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const u1 = `u-disjoint-a-${suffix}`;
    const u2 = `u-disjoint-b-${suffix}`;
    const [a, b] = await Promise.all([
      service.importMembers(planId, [{ userId: u1, dingtalkName: 'A' }]),
      service.importMembers(planId, [{ userId: u2, dingtalkName: 'B' }]),
    ]);
    expect(a.imported + b.imported).toBe(2);
    const plan = await prisma.interviewPlan.findUnique({ where: { id: planId } });
    const invitees = (plan?.inviteeData ?? []) as Array<Record<string, unknown>>;
    expect(invitees.find((e) => e['userId'] === u1)).toEqual({ userId: u1, name: 'A' });
    expect(invitees.find((e) => e['userId'] === u2)).toEqual({ userId: u2, name: 'B' });
  });
});
