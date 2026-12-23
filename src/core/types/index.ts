import { z } from 'zod';

export const DEFAULT_MAX_FOLLOWUPS = 5;

/**
 * InterviewState - 多轮对话完整状态
 *
 * 关键字段说明:
 * - version: 当前数据库版本号 (每次保存后更新)
 * - originalVersion: 加载时的版本号 (用于乐观锁检查，不应被 LangGraph 节点修改)
 * - pendingMessages: 待保存的消息列表 (事务提交前累积)
 * - pendingResponses: 待保存的回复列表 (事务提交前累积)
 */
export const InterviewStateSchema = z.object({
  userId: z.string(),
  templateId: z.string().optional(),
  interviewId: z.string().optional(),
  status: z
    .enum([
      'PENDING',
      'ACTIVE',
      'PROCESSING',
      'WAITING',
      'AWAITING_CONSENT',
      'COMPLETED',
      'CANCELLED',
      'INTERRUPTED',
      'WITHDRAWN',
    ])
    .default('PENDING'),
  userName: z.string().optional(),
  messages: z.array(
    z.object({
      role: z.enum(['user', 'assistant', 'system']),
      content: z.string(),
      timestamp: z.date().optional(),
    })
  ),
  currentQuestion: z.number().default(0),
  followupCount: z.number().default(0),
  maxFollowups: z.number().default(DEFAULT_MAX_FOLLOWUPS),
  responses: z.array(
    z.object({
      questionId: z.string(),
      content: z.string(),
      isFollowup: z.boolean().default(false),
      /**
       * Follow-up round this answer belongs to; 0 for an answer to the question
       * itself. Recorded so a plan can be reviewed per question afterwards —
       * without it every answer looked like it answered a different question.
       *
       * Optional rather than `.default(0)` because states persisted before this
       * field existed have no such key; readers treat a missing value as 0.
       */
      followupDepth: z.number().optional(),
      strategy: z.number().optional(),
    })
  ),
  ratingPromptedAt: z.date().optional(),
  reportGenerated: z.boolean().default(false),
  nudgeCount: z.number().default(0), // 超时提醒计数 (persisted to DB)
  // 多轮对话状态管理字段
  version: z.number().default(1), // 当前数据库版本号 (required for optimistic locking)
  originalVersion: z.number().default(1), // 加载时版本号 (用于乐观锁检查)
  pendingMessages: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant', 'system']),
        content: z.string(),
        // Issue #234: delivery outcome for THIS message, recorded from the send
        // result rather than inferred. `undefined` = unknown (inbound messages,
        // and assistant rows written before the column existed); `false` = the
        // send failed and the startup resend is the right recovery; `true` = it
        // reached DingTalk and must never be re-sent on restart.
        delivered: z.boolean().optional(),
      })
    )
    .default([]), // 待保存消息列表
  pendingResponses: z
    .array(
      z.object({
        questionId: z.string(),
        content: z.string(),
        isFollowup: z.boolean().default(false),
        followupDepth: z.number().optional(),
        strategy: z.number().optional(),
      })
    )
    .default([]), // 待保存回复列表
});

export type InterviewState = z.infer<typeof InterviewStateSchema>;

export interface NodeInput {
  userId: string;
  content: string;
}

export interface NodeOutput {
  response?: string;
  shouldContinue?: boolean;
  nextQuestion?: string;
}

export const DEFAULT_CLOSING_MESSAGE =
  '访谈已结束，非常感谢您拨冗参与！您的分享对我们很有价值，祝您一切顺利！';

export interface TemplateContent {
  /**
   * Display name. Optional because the content JSON stored in the database does
   * not carry it: the name lives in the `Template.name` column and is merged in
   * by `loadTemplateContent`. Declaring it required let the compiler accept code
   * that read it at runtime and interpolated `undefined` into the greeting.
   */
  name?: string;
  description?: string;
  invitationPrompt: string;
  questions: string[];
  closingMessage?: string;
  llmPromptTemplate?: string;
  dimensions?: Array<{
    id: string;
    label: string;
    keywords?: string[];
  }>;
  analysisConfig?: Record<string, unknown>;
  consent?: {
    text: string;
    version?: string;
  };
  retention?: {
    days: number;
    withdrawalPolicy?: 'delete' | 'anonymize';
    contact?: string;
  };
}

export const DEFAULT_TEMPLATE_CONTENT: TemplateContent = {
  name: 'Default Interview',
  invitationPrompt: '您好！欢迎参与本次访谈。',
  questions: [
    '请简单介绍一下您的工作经历？',
    '您在工作中遇到过最大的挑战是什么？',
    '您是如何解决这个挑战的？',
    '您对未来的职业规划是什么？',
  ],
};
