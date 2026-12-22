import { describe, expect, it, vi } from 'vitest';
import { resendLastAssistantMessage } from '../src/server.js';

/**
 * A startup resend goes through the DingTalk work-notification channel, where it
 * looks identical to a fresh bot turn. The interviewee must be able to tell that
 * it is a recovery reminder, not a new question they need to answer.
 */
describe('restart-reminder prefix', () => {
  const iv = (content: string) =>
    ({
      id: 'iv1',
      userId: 'u1',
      messages: [{ id: 'm1', interviewId: 'iv1', role: 'assistant', content, delivered: false }],
    }) as never;

  it('marks the resent message as a restart reminder and quotes the original', () => {
    const sender = { sendTextMessage: vi.fn().mockResolvedValue({ successCount: 1, errors: [] }) };

    resendLastAssistantMessage(sender as never, iv('那我们聊聊食堂怎么样？'));

    const sent = sender.sendTextMessage.mock.calls[0]?.[1];
    expect(sent).toContain('访谈已重启');
    expect(sent).toContain('那我们聊聊食堂怎么样？');
    expect(sent).not.toBe('那我们聊聊食堂怎么样？');
  });
});
