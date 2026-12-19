import type { InterviewState } from '../core/types/index.js';
import type { InterviewStateRepository } from '../repositories/interview-state.repository.js';
import { positiveEnvInt } from '../utils/env-number.js';
import { error, info } from '../utils/logger.js';
import type { ProcessResult } from '../utils/stream-message-utils.js';
import { START_SIGNAL_REPLY, isStartSignal } from './start-signal.js';

/** The callbacks a pre-turn gate needs from the service that owns the turn. */
export interface TurnGateDeps {
  repo: InterviewStateRepository;
  sendReply: (webhook: string, content: string) => Promise<boolean>;
  finishWithReply: (
    webhook: string | undefined,
    response: string,
    interviewId?: string
  ) => Promise<ProcessResult>;
}

/**
 * The refusals that must happen before an interview turn starts.
 *
 * Extracted from `StreamMessageService` so the ordering contract -- acknowledge a
 * bare start signal, then persist the PROCESSING pre-write -- lives in one place
 * and can be exercised without the graph or the retry machinery.
 */
class StreamTurnGatekeeper {
  /**
   * The two refusals that must happen before any turn work starts.
   *
   * Returns the reply to send when the turn must not proceed, or null to continue.
   * Ordered: a start signal is acknowledged BEFORE the PROCESSING pre-write, because
   * acknowledging it must not flip the state nor reach the graph (#231); the pre-write
   * itself then aborts the turn if persistence is unavailable.
   */
  async rejectBeforeTurn(
    state: InterviewState,
    parsed: { userId: string; content: string; sessionWebhook?: string },
    wasPending: boolean,
    deps: TurnGateDeps
  ): Promise<ProcessResult | null> {
    const acknowledged = await this.acknowledgeStartSignal(state, parsed, wasPending, deps);
    if (acknowledged) return acknowledged;
    return this.markProcessing(state, parsed.userId, deps);
  }

  /**
   * Answer a bare start signal without recording it as an answer (#231).
   *
   * Templates close their invitation with "准备好了直接回复任意消息，我们就开始", so the
   * system explicitly invites a message that must not be stored -- yet everything the
   * interviewee sent became a `Response` and advanced the pointer. Only a NON-first
   * turn qualifies: on a first turn the message triggers the greeting and the graph
   * still has to run planningNode to produce it.
   */
  private async acknowledgeStartSignal(
    state: InterviewState,
    parsed: { userId: string; content: string; sessionWebhook?: string },
    wasPending: boolean,
    deps: TurnGateDeps
  ): Promise<ProcessResult | null> {
    if (wasPending || state.status !== 'ACTIVE') return null;
    if (!isStartSignal(parsed.content)) return null;

    info('Start signal acknowledged without consuming a question', {
      userId: parsed.userId,
      interviewId: state.interviewId,
      currentQuestion: state.currentQuestion,
      content: parsed.content,
    });
    return deps.finishWithReply(
      parsed.sessionWebhook,
      START_SIGNAL_REPLY,
      state.interviewId as string | undefined
    );
  }

  /**
   * A finished interview stays closed for a cooldown window so a stray inbound
   * message cannot silently restart the dialog.
   *
   * Returns the reply payload when the cooldown blocked the restart, or null when
   * the user is free to start a new interview.
   */
  async checkRestartCooldown(
    parsed: { userId: string; sessionWebhook?: string },
    deps: TurnGateDeps
  ): Promise<ProcessResult | null> {
    const completed = await deps.repo.findCompletedInterview(parsed.userId);
    if (!completed) return null;

    const cooldownMs = positiveEnvInt('INTERVIEW_COOLDOWN_MINUTES', 30) * 60 * 1000;
    const elapsed = Date.now() - completed.completedAt.getTime();
    if (elapsed >= cooldownMs) return null;

    const remainingMin = Math.ceil((cooldownMs - elapsed) / 60000);
    const cooldownMsg = `您的访谈已经完成，感谢您的参与！如需再次访谈，请等待约 ${remainingMin} 分钟后重试。`;
    if (parsed.sessionWebhook) {
      await deps.sendReply(parsed.sessionWebhook, cooldownMsg);
    }
    info('Cooldown active — blocked interview restart', {
      userId: parsed.userId,
      completedAt: completed.completedAt,
      remainingMinutes: remainingMin,
    });
    return { success: true, response: cooldownMsg };
  }

  /**
   * Persist the PROCESSING status before the LLM call, returning the reply on failure.
   *
   * This pre-write is what makes an interrupted turn detectable on the next message:
   * a state stuck at PROCESSING means the user is resuming, not starting. So a write
   * failure must ABORT the turn -- continuing would run the graph against a state
   * nobody can see, and the next message would look like a fresh start.
   */
  private async markProcessing(
    state: InterviewState,
    userId: string,
    deps: TurnGateDeps
  ): Promise<ProcessResult | null> {
    state.status = 'PROCESSING';
    try {
      await deps.repo.saveFullState(state.interviewId as string, state);
      return null;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Unknown error';
      error('Failed to persist user message before LLM call', { userId, error: errMsg });
      return { success: false, error: errMsg };
    }
  }
}

/** Stateless collaborator; the turn dependencies are supplied per call. */
export const streamTurnGatekeeper = new StreamTurnGatekeeper();
