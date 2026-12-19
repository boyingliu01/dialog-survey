// @no-test-required: covered by tests/interview-state-timeout-repository.test.ts and tests/interview-timeout.service.test.ts
import type { InterviewState } from '../core/types/index.js';
import type { PrismaClient } from '../utils/prisma-client.js';
import { mapInterviewToInterviewState } from './interview-state-mapper.js';

/**
 * The slice of interview-state persistence used by the timeout sweep (#232).
 *
 * Extracted from `InterviewStateRepository` so that class stays focused on the
 * turn's own state transitions. These three members are cohesive: the sweep finds
 * interviews that owe a reply, loads one to decide whether to nudge, and closes it
 * once the nudge budget is exhausted. Callers reach this class through
 * `InterviewStateRepository.timeout` rather than through delegating wrappers,
 * which would merely move the method count without reducing it.
 */
export class InterviewStateTimeoutRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Interviews that owe a reply and have not moved since `idleSince` (#232).
   *
   * Returns ids only: the caller decides one at a time what to do, and loading the
   * full message history for every stalled interview at once would pull the whole
   * conversation table into memory on the first run after a deployment.
   */
  async findStalledInterviewIds(idleSince: Date): Promise<string[]> {
    const rows = await this.prisma.interview.findMany({
      where: {
        status: { in: ['ACTIVE', 'WAITING'] },
        updatedAt: { lt: idleSince },
      },
      select: { id: true },
      orderBy: { updatedAt: 'asc' },
    });
    return rows.map((r) => r.id);
  }

  /**
   * Load a full state by interview id alone, with no owner check (#232).
   *
   * The timeout job is not acting on behalf of anyone — it is the system noticing
   * that an interview stopped — so there is no owner to check against. Kept as its
   * own method rather than a flag on `loadFullState`, so the owner check cannot be
   * switched off accidentally by an ordinary caller.
   */
  async findStateById(interviewId: string): Promise<InterviewState | null> {
    const interview = await this.prisma.interview.findUnique({
      where: { id: interviewId },
      include: {
        messages: { orderBy: { createdAt: 'asc' } },
        responses: { orderBy: { createdAt: 'asc' } },
      },
    });
    return interview ? mapInterviewToInterviewState(interview) : null;
  }

  /**
   * Close a stalled interview as INTERRUPTED (#232), guarded by its current version.
   *
   * Returns false when the version moved — the interviewee answered while the job was
   * deciding — so the caller can treat that as "resumed" rather than "interrupted".
   */
  async markInterrupted(interviewId: string, expectedVersion: number): Promise<boolean> {
    const { count } = await this.prisma.interview.updateMany({
      where: { id: interviewId, version: expectedVersion, status: { in: ['ACTIVE', 'WAITING'] } },
      data: { status: 'INTERRUPTED', completedAt: new Date(), version: { increment: 1 } },
    });
    return count === 1;
  }
}

/** Factory so the owning repository never instantiates a dependency directly. */
export function createInterviewStateTimeoutRepository(
  prisma: PrismaClient
): InterviewStateTimeoutRepository {
  return new InterviewStateTimeoutRepository(prisma);
}
