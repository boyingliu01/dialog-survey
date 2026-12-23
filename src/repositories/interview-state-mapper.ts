import type { InterviewState } from '../core/types/index.js';

/**
 * Maps a Prisma Interview entity (with included messages/responses) to an InterviewState.
 * Duplicated across loadState, loadFullState, and findActiveInterview — extracted for DRY.
 */
export function mapInterviewToInterviewState(interview: {
  userId: string;
  templateId: string;
  id: string;
  status: string;
  currentQuestion: number | null;
  followupCount: number;
  maxFollowups: number;
  nudgeCount: number;
  reportPath: string | null;
  version: number;
  userName?: string | null;
  ratingPromptedAt?: Date | null;
  messages: Array<{
    role: string;
    content: string;
    createdAt: Date;
  }>;
  responses: Array<{
    questionId: string;
    content: string;
    isFollowup: boolean;
    strategy?: number | null;
  }>;
}): InterviewState {
  const state: InterviewState = {
    userId: interview.userId,
    templateId: interview.templateId,
    interviewId: interview.id,
    status: interview.status as InterviewState['status'],
    messages: interview.messages.map((m) => ({
      role: m.role as 'user' | 'assistant' | 'system',
      content: m.content,
      timestamp: m.createdAt,
    })),
    currentQuestion: interview.currentQuestion ?? 0,
    followupCount: interview.followupCount,
    maxFollowups: interview.maxFollowups,
    nudgeCount: interview.nudgeCount,
    responses: interview.responses.map(mapResponseEntry),
    reportGenerated: !!interview.reportPath,
    version: interview.version,
    originalVersion: interview.version,
    pendingMessages: [],
    pendingResponses: [],
    userName: interview.userName ?? undefined,
  };
  return withRatingPromptedAt(state, interview.ratingPromptedAt);
}

function mapResponseEntry(r: {
  questionId: string;
  content: string;
  isFollowup: boolean;
  strategy?: number | null;
}): InterviewState['responses'][number] {
  const mapped: InterviewState['responses'][number] = {
    questionId: r.questionId,
    content: r.content,
    isFollowup: r.isFollowup,
  };
  if (r.strategy != null) mapped.strategy = r.strategy;
  return mapped;
}

function withRatingPromptedAt(
  state: InterviewState,
  ratingPromptedAt?: Date | null
): InterviewState {
  if (!ratingPromptedAt) return state;
  return { ...state, ratingPromptedAt };
}
