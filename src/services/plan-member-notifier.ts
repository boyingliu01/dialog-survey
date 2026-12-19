import { messageSender } from '../integrations/dingtalk/message-sender.js';
import type { DingTalkStreamClient } from '../integrations/dingtalk/stream-client.js';
import type { TokenManager } from '../integrations/dingtalk/token-manager.js';
import { error } from '../utils/logger.js';

/** The 1:1-chat dependencies a reminder run needs for the single-chat channel. */
export interface ReminderChannels {
  streamClient?: DingTalkStreamClient | undefined;
  tokenManager?: TokenManager | undefined;
}

/** Delivers plan reminders over DingTalk's two outbound channels. */
class PlanMemberNotifier {
  /** Send the reminders over the chosen channel. */
  async dispatchReminders(
    targets: Array<{ id: string; userId: string }>,
    planName: string,
    planId: string,
    useSingleChat: boolean,
    channels: ReminderChannels
  ): Promise<{ reminded: number; failed: number }> {
    if (useSingleChat) {
      return this.remindViaSingleChat(targets, planName, planId, channels);
    }
    return this.remindViaWorkNotification(targets, planName, planId);
  }

  /**
   * Remind each target in its own 1:1 chat with the bot.
   *
   * Preferred channel when the Stream client and token manager are wired: the
   * reminder lands in the same conversation the interview happens in.
   */
  private async remindViaSingleChat(
    targets: Array<{ id: string; userId: string }>,
    planName: string,
    planId: string,
    channels: ReminderChannels
  ): Promise<{ reminded: number; failed: number }> {
    const client = channels.streamClient as DingTalkStreamClient;
    const tokenMgr = channels.tokenManager as TokenManager;
    const accessToken = await tokenMgr.getAccessToken();
    let reminded = 0;
    let failed = 0;
    for (const target of targets) {
      const result = await client.sender.sendSingleChatMarkdown(
        target.userId,
        '访谈提醒',
        `**访谈提醒**\n\n您参与的访谈 **"${planName}"** 尚未完成，请在本聊天中回复任意消息继续完成访谈。`,
        accessToken
      );
      if (result.success) {
        reminded++;
      } else {
        failed++;
        error('Reminder send failed (single chat)', {
          planId,
          userId: target.userId,
          error: result.error,
        });
      }
    }
    return { reminded, failed };
  }

  /**
   * Remind every target through the work-notification API, in batches.
   *
   * Each batch is settled independently so one failed send neither aborts the
   * batch nor is silently counted as delivered.
   */
  private async remindViaWorkNotification(
    targets: Array<{ id: string; userId: string }>,
    planName: string,
    planId: string
  ): Promise<{ reminded: number; failed: number }> {
    const message = `【访谈提醒】您参与的访谈 "${planName}" 尚未完成，请抽空回复访谈邀约消息继续完成。`;
    const concurrency = 10;
    let reminded = 0;
    let failed = 0;
    for (let i = 0; i < targets.length; i += concurrency) {
      const batch = targets.slice(i, i + concurrency);
      const results = await Promise.allSettled(
        batch.map((target) => messageSender.sendTextMessage([target.userId], message))
      );
      for (let j = 0; j < results.length; j++) {
        const result = results[j];
        if (result.status === 'fulfilled') {
          reminded++;
          continue;
        }
        failed++;
        const errMsg = result.reason instanceof Error ? result.reason.message : 'send failed';
        error('Reminder send failed', {
          planId,
          userId: batch[j].userId,
          error: errMsg,
        });
      }
    }
    return { reminded, failed };
  }
}

/** Stateless collaborator; channels are supplied per call. */
export const planMemberNotifier = new PlanMemberNotifier();
