import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InterviewStateRepository } from '../src/repositories/interview-state.repository.js';
import { TestDatabase } from './helpers/test-db.js';

/**
 * @test ISSUE-234
 * @intent `Message.delivered` 必须真的落库并能被 startup resend 读到。单元测试只证明了
 *   谓词逻辑，这一层证明"写入 → 读回"的整条链路：迁移加了列、repository 写了值、
 *   fetchStalledInterviews 的 include 能取到它。缺任何一环，谓词就永远读到 NULL，
 *   于是永远重发——这正是 #234 的病。
 * @covers 迁移后的列存在、createMany 写入 delivered、markAssistantMessageDelivery（id 路径与内容回退路径）
 *   只命中最近的 assistant 行、且不误伤更早的已投递行
 */

let testDb: TestDatabase;
let repo: InterviewStateRepository;

beforeAll(async () => {
  testDb = new TestDatabase();
  await testDb.setup();
  repo = new InterviewStateRepository(testDb.getPrisma());
});

afterAll(async () => {
  await testDb?.teardown();
});

async function createInterview(userId: string): Promise<string> {
  const prisma = testDb.getPrisma();
  const template = await prisma.template.create({
    data: {
      name: `Issue 234 Template ${userId}`,
      content: JSON.stringify({ invitationPrompt: 'Hello', questions: ['Q1', 'Q2'] }),
      status: 'DRAFT',
      createdBy: 'admin',
      updatedBy: 'admin',
    },
  });
  const interview = await prisma.interview.create({
    data: { userId, templateId: template.id, status: 'ACTIVE' },
  });
  return interview.id;
}

describe('Message.delivered persistence (issue #234)', () => {
  it('stores the delivery outcome written through createMany', async () => {
    const prisma = testDb.getPrisma();
    const interviewId = await createInterview('u-234-write');
    await prisma.message.createMany({
      data: [
        { interviewId, role: 'assistant', content: 'delivered reply', delivered: true },
        { interviewId, role: 'assistant', content: 'failed reply', delivered: false },
        { interviewId, role: 'user', content: 'no outcome recorded' },
      ],
    });

    const rows = await prisma.message.findMany({
      where: { interviewId },
      orderBy: { createdAt: 'asc' },
    });
    expect(rows.map((r) => r.delivered)).toEqual([true, false, null]);
  });

  it('passes delivered through saveFullState', async () => {
    const interviewId = await createInterview('u-234-full-state');
    const state = await repo.timeout.findStateById(interviewId);
    expect(state).not.toBeNull();
    if (!state) return;

    await repo.saveFullState(interviewId, {
      ...state,
      pendingMessages: [{ role: 'assistant', content: 'sent by saveFullState', delivered: true }],
    });

    const rows = await testDb.getPrisma().message.findMany({ where: { interviewId } });
    const saved = rows.find((r) => r.content === 'sent by saveFullState');
    expect(saved?.delivered).toBe(true);
  });

  it('markAssistantMessageDelivery stamps only the newest UNSTAMPED row', async () => {
    const prisma = testDb.getPrisma();
    const interviewId = await createInterview('u-234-mark');
    // Two identical contents, oldest first. The newest is the one that just
    // failed to send, so only it may be flipped.
    await prisma.message.create({
      data: {
        interviewId,
        role: 'assistant',
        content: 'same text',
        delivered: true,
        createdAt: new Date(2026, 0, 1),
      },
    });
    await prisma.message.create({
      data: {
        interviewId,
        role: 'assistant',
        content: 'same text',
        delivered: null,
        createdAt: new Date(2026, 0, 2),
      },
    });

    const touched = await repo.markAssistantMessageDelivery({
      interviewId,
      content: 'same text',
      delivered: false,
    });
    expect(touched).toBe(1);

    const rows = await prisma.message.findMany({
      where: { interviewId },
      orderBy: { createdAt: 'asc' },
    });
    expect(rows.map((r) => r.delivered)).toEqual([true, false]);
  });

  it('never rewrites a row that already has a delivery outcome', async () => {
    // Code-walkthrough FC-02. Two assistant rows with IDENTICAL text is reachable
    // (a retry, a nudge whose wording repeats, or a template that echoes the same
    // closing message). The older one is already stamped; a content-only match
    // plus `createdAt desc` would be fine only by luck of ordering.
    const prisma = testDb.getPrisma();
    const interviewId = await createInterview('u-234-no-rewrite');
    await prisma.message.create({
      data: {
        interviewId,
        role: 'assistant',
        content: 'same wording',
        delivered: true,
        createdAt: new Date(2026, 0, 1),
      },
    });
    // The newest row is the one this turn just sent, so it is still unknown.
    await prisma.message.create({
      data: {
        interviewId,
        role: 'assistant',
        content: 'same wording',
        delivered: null,
        createdAt: new Date(2026, 0, 2),
      },
    });

    const touched = await repo.markAssistantMessageDelivery({
      interviewId,
      content: 'same wording',
      delivered: false,
    });
    expect(touched).toBe(1);

    const rows = await prisma.message.findMany({
      where: { interviewId },
      orderBy: { createdAt: 'asc' },
    });
    // The already-delivered row must stay `true`; only the unknown one flips.
    expect(rows.map((r) => r.delivered)).toEqual([true, false]);
  });

  it('reports 0 rather than rewriting when every matching row is already stamped', async () => {
    const prisma = testDb.getPrisma();
    const interviewId = await createInterview('u-234-all-stamped');
    await prisma.message.create({
      data: { interviewId, role: 'assistant', content: 'done already', delivered: true },
    });
    expect(
      await repo.markAssistantMessageDelivery({
        interviewId,
        content: 'done already',
        delivered: false,
      })
    ).toBe(0);
    const rows = await prisma.message.findMany({ where: { interviewId } });
    expect(rows[0]?.delivered).toBe(true);
  });

  it('uses the exact message id when the caller supplies one (AR-01)', async () => {
    // The id path is what makes attribution race-free: two assistant rows with
    // IDENTICAL text exist, the caller says which one it just sent, and only that
    // row may change — no ordering heuristic is involved.
    const prisma = testDb.getPrisma();
    const interviewId = await createInterview('u-234-by-id');
    const first = await prisma.message.create({
      data: {
        interviewId,
        role: 'assistant',
        content: 'identical',
        delivered: null,
        createdAt: new Date(2026, 0, 1),
      },
    });
    const second = await prisma.message.create({
      data: {
        interviewId,
        role: 'assistant',
        content: 'identical',
        delivered: null,
        createdAt: new Date(2026, 0, 2),
      },
    });

    // Deliberately target the OLDER row: a content+newest-first match would have
    // picked `second`, so this only passes if the id is actually honoured.
    const touched = await repo.markAssistantMessageDelivery({
      interviewId,
      content: 'identical',
      delivered: true,
      messageId: first.id,
    });
    expect(touched).toBe(1);

    const rows = await prisma.message.findMany({
      where: { interviewId },
      orderBy: { createdAt: 'asc' },
    });
    expect(rows.map((r) => r.delivered)).toEqual([true, null]);
    // `second` is untouched — proven by reading it back, not by the count alone.
    expect(rows.find((r) => r.id === second.id)?.delivered).toBeNull();
  });

  it("does not touch another interview's row when given its id", async () => {
    // The where clause pairs id with interviewId, so a stale or forged id from
    // one interview cannot stamp a message in another.
    const prisma = testDb.getPrisma();
    const mine = await createInterview('u-234-mine');
    const other = await createInterview('u-234-other');
    const foreign = await prisma.message.create({
      data: { interviewId: other, role: 'assistant', content: 'x', delivered: null },
    });

    const touched = await repo.markAssistantMessageDelivery({
      interviewId: mine,
      content: 'x',
      delivered: true,
      messageId: foreign.id,
    });
    expect(touched).toBe(0);
    const row = await prisma.message.findUnique({ where: { id: foreign.id } });
    expect(row?.delivered).toBeNull();
  });

  it('reports 0 when the content does not match any assistant row', async () => {
    const interviewId = await createInterview('u-234-miss');
    await testDb.getPrisma().message.create({
      data: { interviewId, role: 'assistant', content: 'something else', delivered: null },
    });
    expect(
      await repo.markAssistantMessageDelivery({
        interviewId,
        content: 'not present',
        delivered: true,
      })
    ).toBe(0);
  });
});
