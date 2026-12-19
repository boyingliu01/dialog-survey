import { type PrismaClient, SendStatus } from '../utils/prisma-client.js';

/** The outcome of a single resend attempt. */
export type ResendOutcome = { status: 'success' } | { status: 'failure'; errorMsg: string };

/**
 * Writes the outcome of a single invitation resend.
 *
 * Extracted from `InterviewPlanSendService` so the resend flow reads as a
 * decision (find target, send, record) instead of mixing that decision with the
 * DB writes that record it. The recorder holds no state: every call is complete
 * in the prisma client it is given.
 */
class PlanResendRecorder {
  /**
   * Mark the interview sent or failed, and bump the matching plan counter only
   * on a first send.
   *
   * A FAILED send was counted too, so retrying it must not increment again --
   * otherwise a flaky network inflates failedCount far past the number of
   * interviews and the dashboard's success rate drifts away from reality.
   */
  async recordResend(
    prisma: PrismaClient,
    planId: string,
    interviewId: string,
    outcome: ResendOutcome,
    wasAlreadyCounted: boolean
  ): Promise<void> {
    const data =
      outcome.status === 'success'
        ? { sendStatus: SendStatus.SENT, sentAt: new Date(), sendError: null }
        : { sendStatus: SendStatus.FAILED, sendError: outcome.errorMsg };
    await prisma.interview.update({ where: { id: interviewId }, data });

    if (!wasAlreadyCounted) {
      await this.bumpPlanCounter(
        prisma,
        planId,
        outcome.status === 'success' ? 'sentCount' : 'failedCount'
      );
    }
  }

  /** Increment one of the plan's send counters. */
  private async bumpPlanCounter(
    prisma: PrismaClient,
    planId: string,
    field: 'sentCount' | 'failedCount'
  ): Promise<void> {
    await prisma.interviewPlan.update({
      where: { id: planId },
      data: { [field]: { increment: 1 } },
    });
  }
}

/** Stateless collaborator; the prisma client is supplied per call. */
export const planResendRecorder = new PlanResendRecorder();
