import { describe, expect, it, vi } from 'vitest';
import { planResendRecorder } from '../src/services/plan-resend-recorder.js';
import { type PrismaClient, SendStatus } from '../src/utils/prisma-client.js';

function makePrisma() {
  return {
    interview: { update: vi.fn().mockResolvedValue({}) },
    interviewPlan: { update: vi.fn().mockResolvedValue({}) },
  };
}

const asPrisma = (p: ReturnType<typeof makePrisma>): PrismaClient => p as unknown as PrismaClient;

describe('planResendRecorder', () => {
  it('marks a successful resend and bumps sentCount on a first send', async () => {
    const prisma = makePrisma();
    await planResendRecorder.recordResend(
      asPrisma(prisma),
      'plan-1',
      'int-1',
      { status: 'success' },
      false
    );
    expect(prisma.interview.update).toHaveBeenCalledWith({
      where: { id: 'int-1' },
      data: { sendStatus: SendStatus.SENT, sentAt: expect.any(Date), sendError: null },
    });
    expect(prisma.interviewPlan.update).toHaveBeenCalledWith({
      where: { id: 'plan-1' },
      data: { sentCount: { increment: 1 } },
    });
  });

  it('marks a failed resend and bumps failedCount on a first send', async () => {
    const prisma = makePrisma();
    await planResendRecorder.recordResend(
      asPrisma(prisma),
      'plan-1',
      'int-1',
      { status: 'failure', errorMsg: 'boom' },
      false
    );
    expect(prisma.interview.update).toHaveBeenCalledWith({
      where: { id: 'int-1' },
      data: { sendStatus: SendStatus.FAILED, sendError: 'boom' },
    });
    expect(prisma.interviewPlan.update).toHaveBeenCalledWith({
      where: { id: 'plan-1' },
      data: { failedCount: { increment: 1 } },
    });
  });

  it('does not inflate counters when the interview was already counted', async () => {
    const prisma = makePrisma();
    await planResendRecorder.recordResend(
      asPrisma(prisma),
      'plan-1',
      'int-1',
      { status: 'failure', errorMsg: 'boom' },
      true
    );
    expect(prisma.interviewPlan.update).not.toHaveBeenCalled();
  });
});
