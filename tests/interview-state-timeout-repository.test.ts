import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InterviewStateTimeoutRepository } from '../src/repositories/interview-state-timeout.repository.js';
import type { PrismaClient } from '../src/utils/prisma-client.js';

describe('InterviewStateTimeoutRepository (extracted from InterviewStateRepository)', () => {
  let repo: InterviewStateTimeoutRepository;
  let mockPrisma: {
    interview: {
      findMany: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
      updateMany: ReturnType<typeof vi.fn>;
    };
  };

  beforeEach(() => {
    mockPrisma = {
      interview: {
        findMany: vi.fn(),
        findUnique: vi.fn(),
        updateMany: vi.fn(),
      },
    };
    repo = new InterviewStateTimeoutRepository(mockPrisma as unknown as PrismaClient);
  });

  it('lists only ACTIVE/WAITING interviews older than the idle cutoff, oldest first', async () => {
    mockPrisma.interview.findMany.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);

    const ids = await repo.findStalledInterviewIds(new Date('2026-01-01T00:00:00Z'));

    expect(ids).toEqual(['a', 'b']);
    expect(mockPrisma.interview.findMany).toHaveBeenCalledWith({
      where: {
        status: { in: ['ACTIVE', 'WAITING'] },
        updatedAt: { lt: new Date('2026-01-01T00:00:00Z') },
      },
      select: { id: true },
      orderBy: { updatedAt: 'asc' },
    });
  });

  it('returns null when the interview id does not exist', async () => {
    mockPrisma.interview.findUnique.mockResolvedValue(null);

    await expect(repo.findStateById('missing')).resolves.toBeNull();
  });

  it('maps a loaded interview into a full state', async () => {
    mockPrisma.interview.findUnique.mockResolvedValue({
      id: 'i1',
      userId: 'u1',
      templateId: 't1',
      status: 'ACTIVE',
      version: 2,
      currentQuestion: 1,
      followupCount: 0,
      maxFollowups: 5,
      reportPath: null,
      userName: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      completedAt: null,
      messages: [],
      responses: [],
    });

    const state = await repo.findStateById('i1');

    expect(state).not.toBeNull();
    expect(state?.interviewId).toBe('i1');
    expect(state?.userId).toBe('u1');
  });

  it('closes a stalled interview only when its version still matches', async () => {
    mockPrisma.interview.updateMany.mockResolvedValue({ count: 1 });

    const closed = await repo.markInterrupted('i1', 7);

    expect(closed).toBe(true);
    expect(mockPrisma.interview.updateMany).toHaveBeenCalledWith({
      where: { id: 'i1', version: 7, status: { in: ['ACTIVE', 'WAITING'] } },
      data: { status: 'INTERRUPTED', completedAt: expect.any(Date), version: { increment: 1 } },
    });
  });

  it('returns false when the interviewee replied first (version moved)', async () => {
    mockPrisma.interview.updateMany.mockResolvedValue({ count: 0 });

    await expect(repo.markInterrupted('i1', 7)).resolves.toBe(false);
  });
});
