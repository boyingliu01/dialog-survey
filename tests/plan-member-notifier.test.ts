import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sendTextMessage } = vi.hoisted(() => ({ sendTextMessage: vi.fn() }));
vi.mock('../src/integrations/dingtalk/message-sender.js', () => ({
  messageSender: { sendTextMessage },
}));

import type { DingTalkStreamClient } from '../src/integrations/dingtalk/stream-client.js';
import type { TokenManager } from '../src/integrations/dingtalk/token-manager.js';
import { planMemberNotifier } from '../src/services/plan-member-notifier.js';

const targets = [
  { id: 'i1', userId: 'u1' },
  { id: 'i2', userId: 'u2' },
];

describe('planMemberNotifier', () => {
  beforeEach(() => vi.clearAllMocks());

  it('sends work notifications and tallies settled failures', async () => {
    sendTextMessage.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('send failed'));

    const result = await planMemberNotifier.dispatchReminders(targets, 'Plan', 'plan-1', false, {});

    expect(sendTextMessage).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ reminded: 1, failed: 1 });
  });

  it('uses one 1:1 chat per target when the single-chat channel is wired', async () => {
    const sendSingleChatMarkdown = vi
      .fn()
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false, error: 'nope' });
    const getAccessToken = vi.fn().mockResolvedValue('token');
    const streamClient = { sender: { sendSingleChatMarkdown } } as unknown as DingTalkStreamClient;
    const tokenManager = { getAccessToken } as unknown as TokenManager;

    const result = await planMemberNotifier.dispatchReminders(targets, 'Plan', 'plan-1', true, {
      streamClient,
      tokenManager,
    });

    expect(getAccessToken).toHaveBeenCalledTimes(1);
    expect(sendSingleChatMarkdown).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ reminded: 1, failed: 1 });
  });
});
