import { describe, expect, it } from 'vitest';
import { shouldResendOnStartup } from '../src/server.js';

/**
 * @test ISSUE-234
 * @intent 重启/升级不得向"投递情况已知成功"的进行中访谈重发消息。原实现只按
 *   status ∈ {ACTIVE, PROCESSING} 无差别重发末条 assistant 消息，实测升级一次就打扰了
 *   两名真实受访者（v1.11.21 → v1.19.3），且每次重建容器都会重演。
 * @covers 三种不应重发的情形（无消息 / 末条不是 assistant / 已知投递成功），
 *   以及两种应重发的情形（已知失败 / 未知），并验证默认方向是保守的
 */

type LastMessage = { role: string; content: string; delivered?: boolean | null };
/** The exact shape `fetchStalledInterviews` hands to the predicate. */
type StalledInterview = Parameters<typeof shouldResendOnStartup>[0];

/**
 * Build one interview whose `messages` are the FULL rows Prisma returns.
 * A partial fixture would compile only through a cast, and a cast is what lets
 * a predicate start reading a field the query does not select.
 */
function interview(
  messages: LastMessage[],
  id = '7837c84b-23ba-4124-8607-1ab401d7b00b'
): StalledInterview {
  return {
    id,
    userId: '1203',
    messages: messages.map((m, index) => ({
      id: `${id}-m${index}`,
      interviewId: id,
      role: m.role,
      content: m.content,
      messageId: null,
      delivered: m.delivered ?? null,
      createdAt: new Date(2026, 10, 11, 10, index),
    })),
  } as StalledInterview;
}

describe('shouldResendOnStartup (issue #234)', () => {
  it('does NOT re-send when the last assistant message was delivered', () => {
    // The exact harm from #234: a delivered reply re-sent on the next restart.
    const iv = interview([{ role: 'assistant', content: '第 3 个问题', delivered: true }]);
    expect(shouldResendOnStartup(iv)).toBe(false);
  });

  it('DOES re-send when the send is known to have failed', () => {
    // `delivered: false` is written only from an observed send failure, so this
    // is the case the startup resend exists for.
    const iv = interview([{ role: 'assistant', content: '第 3 个问题', delivered: false }]);
    expect(shouldResendOnStartup(iv)).toBe(true);
  });

  it('DOES re-send when delivery is unknown (rows predating the column)', () => {
    // A duplicate is recoverable; a silently lost reply is not. The default must
    // lean towards re-sending, and this test pins that direction so a "tidy up"
    // cannot quietly invert it.
    const iv = interview([{ role: 'assistant', content: '第 3 个问题', delivered: null }]);
    expect(shouldResendOnStartup(iv)).toBe(true);
  });

  it('does NOT re-send when the last turn belongs to the user', () => {
    // The bot is waiting for the next answer; there is no unanswered assistant
    // message at the tail, so re-sending would invent a turn.
    const iv = interview([{ role: 'user', content: '我的回答' }]);
    expect(shouldResendOnStartup(iv)).toBe(false);
  });

  it('does NOT re-send when the interview has no messages at all', () => {
    expect(shouldResendOnStartup(interview([]))).toBe(false);
  });

  it('only considers the LAST message, not an earlier assistant turn', () => {
    // An earlier delivered reply must not suppress recovery of a later failed
    // one: the resend looks at the tail, and the tail here failed.
    const iv = interview([
      { role: 'assistant', content: '第 4 个问题', delivered: false },
      { role: 'assistant', content: '第 3 个问题', delivered: true },
    ]);
    expect(shouldResendOnStartup(iv)).toBe(true);
  });
});
