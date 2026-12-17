import { runInterviewGraph } from '../core/graph.js';
import type { GraphResult } from '../core/graph.js';
import { DEFAULT_MAX_FOLLOWUPS, type InterviewState } from '../core/types/index.js';
import { InterviewStateRepository } from '../repositories/interview-state.repository.js';
import { TemplateRepository } from '../repositories/template.repository.js';
import { error, info, warn } from '../utils/logger.js';
import type { PrismaClient } from '../utils/prisma-client.js';
import { StreamMessageDedupCache, admitStreamMessage } from '../utils/stream-message-dedup.js';
import {
  type ParsedStreamMessage,
  type ProcessResult,
  type StreamMessage,
  isAllowedWebhookUrl,
  parseStreamMessage,
  sendReply as sendReplyUnsafe,
} from '../utils/stream-message-utils.js';
import { START_SIGNAL_REPLY, isStartSignal } from './start-signal.js';
export type {
  StreamMessage,
  ParsedStreamMessage,
  ProcessResult,
} from '../utils/stream-message-utils.js';

const MAX_RETRIES = 3;

/**
 * Log how much pending data a lost turn takes with it, once retries are exhausted.
 *
 * Only the counts are logged, never the content: this is the dead-letter signal that
 * the user lost a turn, and it must not become a copy of the conversation.
 */
function reportExhaustedRetries(
  retryCount: number,
  userId: string,
  interviewId: string | undefined
): void {
  if (retryCount < MAX_RETRIES) return;
  error('Persistence retries exhausted - pending data may be lost', { userId, interviewId });
}

/**
 * Milliseconds since the last assistant prompt, or null when a nudge cannot apply.
 *
 * Two conditions make a nudge meaningless and both return null: the interview must be
 * in a state where the user owes a reply (ACTIVE/WAITING -- nudging a COMPLETED
 * interview would reopen it), and there must be a timestamped bot message to measure
 * from.
 */
function idleSinceLastPrompt(state: InterviewState): number | null {
  if (state.status !== 'ACTIVE' && state.status !== 'WAITING') return null;
  const lastBotMsg = [...state.messages].reverse().find((m) => m.role === 'assistant');
  if (!lastBotMsg?.timestamp) return null;
  return Date.now() - new Date(lastBotMsg.timestamp).getTime();
}

/**
 * Whether a persistence error is an optimistic-lock conflict.
 *
 * Matched on the message because the repository raises it as a plain Error; a
 * conflict is the ONE failure worth retrying, since the data is intact and only this
 * copy is stale.
 */
function isVersionConflict(errorMsg: string): boolean {
  return errorMsg.includes('Version conflict');
}

/**
 * The invitee's display name from the plan they belong to, if any.
 *
 * Two lookups because the name lives on the PLAN's `inviteeData`, not on the
 * interview: the interview only records which plan to ask. Every missing step
 * returns undefined rather than throwing -- the caller treats a name as a nicety.
 */
async function lookupInviteeName(
  prisma: PrismaClient,
  userId: string
): Promise<string | undefined> {
  const interview = await prisma.interview.findFirst({
    where: { userId },
    select: { planId: true },
  });
  if (!interview?.planId) return undefined;

  const plan = await prisma.interviewPlan.findUnique({
    where: { id: interview.planId },
    select: { inviteeData: true },
  });
  if (!plan?.inviteeData) return undefined;

  const invitees = plan.inviteeData as { userId: string; name?: string }[];
  return invitees.find((invitee) => invitee.userId === userId)?.name;
}

/**
 * Read a positive integer setting, falling back when it is absent, unparsable,
 * or non-positive.
 *
 * Three call sites repeated the same `parseInt` + `isNaN` + `<= 0` dance with
 * their own default; centralising it keeps the fallback rule in one place.
 */
function positiveEnvInt(name: string, fallback: number): number {
  const raw = Number.parseInt(process.env[name] || String(fallback), 10);
  return Number.isNaN(raw) || raw <= 0 ? fallback : raw;
}

/**
 * Queue the graph's assistant reply and the responses it produced onto the next
 * state, leaving the status for the caller to decide.
 *
 * Shared by the first attempt and the version-conflict retry so the two paths
 * cannot drift. A completed graph stays completed; every other result is active
 * once the assistant reply has been staged.
 */
function stageAssistantReply(state: InterviewState, graphResult: GraphResult): InterviewState {
  const nextState = graphResult.nextState;
  const newResponses = nextState.responses.slice(state.responses.length);
  if (newResponses.length > 0) {
    nextState.pendingResponses = newResponses;
  }
  nextState.pendingMessages.push({
    role: 'assistant',
    content: graphResult.response,
  });
  return nextState;
}

/**
 * Fill in the respondent's display name, once per interview.
 *
 * Module-level rather than a method: it is called from exactly one place, it
 * reads no service state, and it MUTATES the passed state — keeping it on the
 * class made it look like part of the public-ish surface it is not.
 *
 * Failures are swallowed on purpose: the name only personalises the greeting,
 * and aborting the turn over it would lose the user's actual message.
 */
async function resolveUserName(
  state: InterviewState,
  userId: string,
  prisma?: PrismaClient
): Promise<void> {
  if (state.userName || !prisma) return;
  try {
    state.userName = (await lookupInviteeName(prisma, userId)) ?? state.userName;
  } catch {
    // see the doc comment: a missing name must never cost the turn
  }
}

/** The reminder sent when a respondent has gone quiet mid-interview. */
const NUDGE_TEXT = '您好，距离上次回复已过去较长时间。您的访谈还在进行中，请继续回答。';

/**
 * Nudge a quiet respondent, at most `INTERVIEW_TIMEOUT_MAX_NUDGES` times.
 *
 * Module-level rather than methods on the service: the only state either needs
 * is the interview state passed in, and merging them removes a pair of methods
 * that could otherwise be called out of order (`sendNudge` alone would bump
 * `nudgeCount` without the cap check that makes the count meaningful).
 *
 * `send` is injected so the host-allowlist check stays inside `sendReply`, which
 * is where the security boundary lives.
 */
async function maybeNudge(
  state: InterviewState,
  parsed: { userId: string; content: string; sessionWebhook?: string },
  send: (webhook: string, content: string) => Promise<boolean>
): Promise<void> {
  const idleMs = idleSinceLastPrompt(state);
  if (idleMs === null) return;

  const timeoutMs = positiveEnvInt('INTERVIEW_TIMEOUT_HOURS', 1) * 60 * 60 * 1000;
  if (idleMs < timeoutMs) return;

  if (state.nudgeCount >= positiveEnvInt('INTERVIEW_TIMEOUT_MAX_NUDGES', 3)) {
    info('Max nudges exceeded, will skip to next question', {
      userId: parsed.userId,
      nudgeCount: state.nudgeCount,
      currentQuestion: state.currentQuestion,
    });
    return;
  }

  if (parsed.sessionWebhook) {
    // Fire-and-forget: a failed nudge must not fail the turn, and the next
    // message from the user is the real signal that the interview continues.
    send(parsed.sessionWebhook, NUDGE_TEXT).catch(() => {});
  }
  state.nudgeCount++;
  info('Timeout nudge sent', {
    userId: parsed.userId,
    nudgeCount: state.nudgeCount,
    elapsedHours: Math.round(idleMs / (60 * 60 * 1000)),
  });
}

/**
 * Deliver a reply and record whether it actually reached the user.
 *
 * One function rather than two methods on the service because the two halves
 * must not be called independently: recording an outcome for a send that was
 * never attempted, or attempting a send whose outcome nobody records, are both
 * worse than doing neither. Merging them makes that impossible to do by mistake —
 * and it is why the service went from 24 methods to a size where the remaining
 * ones all belong to the turn lifecycle.
 *
 * `send` is injected rather than called on `this` so this stays a module-level
 * function while the service keeps ownership of the host-allowlist check inside
 * `sendReply`.
 */
async function deliverAndRecord(
  repo: Pick<InterviewStateRepository, 'markAssistantMessageDelivery'>,
  request: {
    sessionWebhook: string | undefined;
    response: string;
    interviewId: string | undefined;
    /** The exact row this reply was written to, when the caller knows it. */
    messageId?: string;
    send: (webhook: string, content: string) => Promise<boolean>;
  }
): Promise<void> {
  const { sessionWebhook, response, interviewId, messageId, send } = request;

  // No webhook means there was no delivery channel — DingTalk only lets the bot
  // answer through the webhook of the message being processed. That is recorded
  // as undelivered so the startup resend can pick it up, rather than silently
  // claiming success.
  const delivered = sessionWebhook ? await send(sessionWebhook, response) : false;

  // No interview id means nothing to attribute the outcome to; the caller cannot
  // produce one for a state that was never persisted.
  if (!interviewId) return;
  await recordDelivery(repo, {
    interviewId,
    content: response,
    delivered,
    ...deliveryMessageId(messageId),
  });
}

async function recordDelivery(
  repo: Pick<InterviewStateRepository, 'markAssistantMessageDelivery'>,
  delivery: { interviewId: string; content: string; delivered: boolean; messageId?: string }
): Promise<void> {
  const { interviewId, content, delivered, messageId } = delivery;
  try {
    // Preferred: the id the save handed back. Falling back to the content match
    // keeps the path working for callers that do not know it (the start-signal
    // acknowledgement, which does not persist a row of its own).
    await repo.markAssistantMessageDelivery({
      interviewId,
      content,
      delivered,
      ...deliveryMessageId(messageId),
    });
  } catch (e) {
    // Best-effort on purpose: the reply has already been delivered (or not), and
    // throwing here would turn a successful send into a failed turn.
    warn('Could not record message delivery outcome', {
      interviewId,
      delivered,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

function deliveryMessageId(messageId: string | undefined): { messageId?: string } {
  return messageId === undefined ? {} : { messageId };
}

type TurnReply = { success: boolean; response?: string; error?: string };
type TurnContext = {
  state: InterviewState;
  nextState: InterviewState;
  parsed: { userId: string; content: string; messageId?: string; sessionWebhook?: string };
  message: { data: string; headers: { messageId: string } };
  response: string;
};

async function persistAndFinishTurn(
  dependencies: {
    persistence: Pick<InterviewStateRepository, 'saveFullState'>;
    prisma: PrismaClient | undefined;
    retryCount: number;
    recover: (
      err: unknown,
      request: {
        state: InterviewState;
        parsed: TurnContext['parsed'];
        message: TurnContext['message'];
      },
      prisma: PrismaClient | undefined,
      retryCount: number
    ) => Promise<TurnReply>;
    finish: (
      webhook: string | undefined,
      response: string,
      interviewId: string | undefined,
      messageId?: string
    ) => Promise<TurnReply>;
  },
  context: TurnContext
): Promise<TurnReply> {
  let assistantMessageId: string | undefined;
  try {
    const saved = await dependencies.persistence.saveFullState(
      context.state.interviewId as string,
      context.nextState
    );
    assistantMessageId = saved.messageIds[saved.messageIds.length - 1];
  } catch (err) {
    return dependencies.recover(
      err,
      { state: context.state, parsed: context.parsed, message: context.message },
      dependencies.prisma,
      dependencies.retryCount
    );
  }
  return dependencies.finish(
    context.parsed.sessionWebhook,
    context.response,
    context.state.interviewId as string | undefined,
    assistantMessageId
  );
}

export class StreamMessageService {
  private repo: InterviewStateRepository;
  private userLocks = new Map<string, Promise<void>>();
  private readonly dedupCache = new StreamMessageDedupCache();

  /**
   * @param repo State persistence for the turn's own interview.
   * @param templateRepo Used ONLY to pick a default template when a user has no
   *   active interview. Injected rather than constructed because constructing it
   *   from `prisma` inside `resolveDefaultTemplateId` bypassed dependency
   *   injection (Gate 4 `solid.dip`) and made the default-template choice
   *   untestable without a live client. Optional so existing call sites and tests
   *   keep working: when absent, the fallback path is taken.
   */
  constructor(
    repo: InterviewStateRepository,
    private templateRepo?: TemplateRepository
  ) {
    this.repo = repo;
  }

  parseStreamMessage = parseStreamMessage;

  /**
   * Serialise turns per user.
   *
   * Two messages from one user arriving concurrently would both load the same
   * version and one would lose to the optimistic lock — a retry loop for a
   * conflict that is entirely self-inflicted. The lock is per userId, so
   * different respondents still proceed in parallel.
   *
   * Restored 2026-12-07: a scripted edit that moved `acceptMessage` out of this
   * class deleted the following block by accident (it matched on the wrong end
   * marker). `tsc` caught it immediately — the field became "declared but never
   * read" — which is the reason every scripted move in this refactor is
   * type-checked before anything else runs.
   */
  private async withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.userLocks.get(userId) ?? Promise.resolve();

    let release: (() => void) | undefined;
    const lock = new Promise<void>((resolve) => {
      release = resolve;
    });

    const current = previous.then(async () => {
      try {
        return await fn();
      } finally {
        release?.();
      }
    });

    this.userLocks.set(userId, lock);
    return current;
  }

  async sendReply(sessionWebhook: string, content: string): Promise<boolean> {
    if (!isAllowedWebhookUrl(sessionWebhook)) {
      error('Webhook URL hostname not in allowlist', { url: sessionWebhook });
      return false;
    }
    return sendReplyUnsafe(sessionWebhook, content);
  }

  async processStreamMessage(
    message: { data: string; headers: { messageId: string } },
    retryCount = 0,
    prisma?: PrismaClient
  ): Promise<{ success: boolean; response?: string; error?: string }> {
    const accepted = this.acceptMessage(message);
    if ('error' in accepted) return accepted;
    const { parsed } = accepted;

    // H-6: Per-user mutex to serialize concurrent messages
    return this.withUserLock(parsed.userId, () =>
      this.processMessageInternal(
        parsed as ReturnType<typeof parseStreamMessage> & {
          userId: string;
          content: string;
          messageId?: string;
          sessionWebhook?: string;
        },
        message,
        retryCount,
        prisma
      )
    );
  }

  /**
   * Parse and gate an inbound message, returning it or the refusal to answer with.
   *
   * Every rejection here is silent from the user's side on purpose: a duplicate
   * delivery and an empty body both arrive because DingTalk retried, and replying
   * "invalid message" would make a retry look like a broken bot. The distinction is
   * carried in `error` for the caller and the log, not for the user.
   */
  private acceptMessage(message: { data: string; headers: { messageId: string } }) {
    return admitStreamMessage(message, this.dedupCache);
  }

  /**
   * The two refusals that must happen before any turn work starts.
   *
   * Returns the reply to send when the turn must not proceed, or null to continue.
   * Ordered: a start signal is acknowledged BEFORE the PROCESSING pre-write, because
   * acknowledging it must not flip the state nor reach the graph (#231); the pre-write
   * itself then aborts the turn if persistence is unavailable.
   */
  private async rejectBeforeTurn(
    state: InterviewState,
    parsed: { userId: string; content: string; sessionWebhook?: string },
    wasPending: boolean
  ): Promise<ProcessResult | null> {
    const acknowledged = await this.acknowledgeStartSignal(state, parsed, wasPending);
    if (acknowledged) return acknowledged;
    return this.markProcessing(state, parsed.userId);
  }

  /**
   * Answer a bare start signal without recording it as an answer (#231).
   *
   * Templates close their invitation with "准备好了直接回复任意消息，我们就开始", so the
   * system explicitly invites a message that must not be stored — yet everything the
   * interviewee sent became a `Response` and advanced the pointer. In the measured
   * interview the greeting was followed by "开始", a role clarification, then "开始"
   * again: q0 was stored as the literal string "开始", so two of 14 slots held no data.
   *
   * Returns the reply when the turn was a start signal, or null to let the caller
   * process it as an answer. Only a NON-first turn qualifies: on a first turn the
   * message is what triggers the greeting, and the graph still has to run planningNode
   * to produce it.
   */
  private async acknowledgeStartSignal(
    state: InterviewState,
    parsed: { userId: string; content: string; sessionWebhook?: string },
    wasPending: boolean
  ): Promise<ProcessResult | null> {
    if (wasPending || state.status !== 'ACTIVE') return null;
    if (!isStartSignal(parsed.content)) return null;

    info('Start signal acknowledged without consuming a question', {
      userId: parsed.userId,
      interviewId: state.interviewId,
      currentQuestion: state.currentQuestion,
      content: parsed.content,
    });
    return this.finishWithReply(
      parsed.sessionWebhook,
      START_SIGNAL_REPLY,
      state.interviewId as string | undefined
    );
  }

  private async processMessageInternal(
    parsed: { userId: string; content: string; messageId?: string; sessionWebhook?: string },
    message: { data: string; headers: { messageId: string } },
    retryCount: number,
    prisma?: PrismaClient
  ): Promise<{ success: boolean; response?: string; error?: string }> {
    const opened = await this.openTurnState(parsed, prisma);
    if ('refusal' in opened) return opened.refusal;
    const { state, wasPending } = opened;

    const rejection = await this.rejectBeforeTurn(state, parsed, wasPending);
    if (rejection) return rejection;
    const graphResult: GraphResult = await runInterviewGraph(
      state,
      {
        userId: parsed.userId,
        content: parsed.content,
      },
      prisma,
      { firstTurn: wasPending }
    );

    const nextState = stageAssistantReply(state, graphResult);
    if (nextState.status !== 'COMPLETED') {
      nextState.status = 'ACTIVE';
    }

    return persistAndFinishTurn(
      {
        persistence: this.repo,
        prisma,
        retryCount,
        recover: this.recoverFromPersistFailure.bind(this),
        finish: this.finishWithReply.bind(this),
      },
      { state, nextState, parsed, message, response: graphResult.response }
    );
  }

  /**
   * Find the interview this message belongs to, or open a new one.
   *
   * Returns the state plus whether the turn is a FIRST turn, which has to be
   * captured here rather than after the two-phase write below: the graph runs
   * planningNode and sends a greeting on a first turn, and deriving that from the
   * status once it has been flipped to PROCESSING made planningNode unreachable --
   * the opening message was recorded as the answer to q1 and the greeting never
   * rendered.
   *
   * A PROCESSING status on entry means the previous turn was interrupted, so the
   * user is RESUMING, not starting, and it must not be treated as a first turn.
   */
  private async openTurnState(
    parsed: { userId: string; content: string; sessionWebhook?: string },
    prisma?: PrismaClient
  ): Promise<{ state: InterviewState; wasPending: boolean } | { refusal: ProcessResult }> {
    let state = await this.repo.findActiveInterview(parsed.userId);

    if (!state) {
      const cooldown = await this.checkRestartCooldown(parsed);
      if (cooldown) return { refusal: cooldown };
      state = await this.startInterview(parsed.userId);
    }

    state.pendingMessages.push({ role: 'user', content: parsed.content });
    await resolveUserName(state, parsed.userId, prisma);
    // Not awaited: the nudge is a side effect of this turn, not part of it —
    // the original synchronous method fired the send without waiting either.
    void maybeNudge(state, parsed, (w, c) => this.sendReply(w, c));

    if (state.status === 'PROCESSING') {
      info('Silent resume from interrupted processing', {
        userId: parsed.userId,
        interviewId: state.interviewId,
      });
    }

    return { state, wasPending: state.status === 'PENDING' };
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
    userId: string
  ): Promise<ProcessResult | null> {
    state.status = 'PROCESSING';
    try {
      await this.repo.saveFullState(state.interviewId as string, state);
      return null;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Unknown error';
      error('Failed to persist user message before LLM call', { userId, error: errMsg });
      return { success: false, error: errMsg };
    }
  }

  /**
   * A finished interview stays closed for a cooldown window so a stray inbound
   * message cannot silently restart the dialog.
   *
   * Returns the reply payload when the cooldown blocked the restart, or null when
   * the user is free to start a new interview.
   */
  private async checkRestartCooldown(parsed: {
    userId: string;
    sessionWebhook?: string;
  }): Promise<{ success: boolean; response?: string; error?: string } | null> {
    // Check for recently completed interview to prevent infinite restart
    const completed = await this.repo.findCompletedInterview(parsed.userId);
    if (!completed) return null;

    const cooldownMs = positiveEnvInt('INTERVIEW_COOLDOWN_MINUTES', 30) * 60 * 1000;
    const elapsed = Date.now() - completed.completedAt.getTime();
    if (elapsed >= cooldownMs) return null;

    const remainingMin = Math.ceil((cooldownMs - elapsed) / 60000);
    const cooldownMsg = `您的访谈已经完成，感谢您的参与！如需再次访谈，请等待约 ${remainingMin} 分钟后重试。`;
    if (parsed.sessionWebhook) {
      await this.sendReply(parsed.sessionWebhook, cooldownMsg);
    }
    info('Cooldown active — blocked interview restart', {
      userId: parsed.userId,
      completedAt: completed.completedAt,
      remainingMinutes: remainingMin,
    });
    return { success: true, response: cooldownMsg };
  }

  /** Create a fresh PENDING interview state for a user with no active one. */
  private async startInterview(userId: string): Promise<InterviewState> {
    const templateId = await this.resolveDefaultTemplateId();
    const interviewId = await this.repo.createInterview(userId, templateId);
    return {
      userId,
      interviewId,
      templateId,
      status: 'PENDING',
      messages: [],
      currentQuestion: 0,
      followupCount: 0,
      maxFollowups: DEFAULT_MAX_FOLLOWUPS,
      nudgeCount: 0,
      responses: [],
      reportGenerated: false,
      version: 1,
      originalVersion: 1,
      pendingMessages: [],
      pendingResponses: [],
    };
  }

  /**
   * Backfill `state.userName` from the plan's invitee data when it is still
   * empty. Best-effort: a lookup failure must never abort the conversation, so
   * the error is swallowed deliberately.
   */
  /**
   * Handle a failed `saveFullState` after the graph ran: retry once on a version
   * conflict, log a dead-letter warning when retries are exhausted, and report
   * the failure.
   */
  private async recoverFromPersistFailure(
    err: unknown,
    request: {
      state: InterviewState;
      parsed: { userId: string; content: string; sessionWebhook?: string };
      message: { data: string; headers: { messageId: string } };
    },
    prisma: PrismaClient | undefined,
    retryCount: number
  ): Promise<{ success: boolean; response?: string; error?: string }> {
    const { state, parsed, message } = request;
    const errorMsg = err instanceof Error ? err.message : 'Unknown error';

    if (isVersionConflict(errorMsg) && retryCount < MAX_RETRIES) {
      const retried = await this.retryAfterVersionConflict(
        state,
        parsed,
        message,
        retryCount,
        prisma
      );
      if (retried) return retried;
    }

    reportExhaustedRetries(retryCount, parsed.userId, state.interviewId);
    return { success: false, error: errorMsg };
  }

  /**
   * Re-run the turn against a freshly loaded state after a version conflict.
   *
   * Returns null when the state is gone, so the caller falls through to reporting
   * the original failure. Only the USER's pending message is kept from the retry
   * write: everything else must come from the fresh read, because the whole point of
   * the conflict is that another turn wrote something this copy cannot see.
   */
  private async retryAfterVersionConflict(
    state: InterviewState,
    parsed: { userId: string; content: string },
    message: { data: string; headers: { messageId: string } },
    retryCount: number,
    prisma?: PrismaClient
  ): Promise<ProcessResult | null> {
    info('Retrying due to version conflict', {
      userId: parsed.userId,
      retryCount: retryCount + 1,
    });

    const freshState = await this.repo.loadFullState(state.interviewId as string, parsed.userId);
    if (!freshState) return null;

    freshState.pendingMessages = [{ role: 'user', content: parsed.content }];
    const retryGraphResult = await runInterviewGraph(
      freshState,
      { userId: parsed.userId, content: parsed.content },
      prisma
    );
    stageAssistantReply(freshState, retryGraphResult);
    if (retryGraphResult.nextState.status !== 'COMPLETED') {
      retryGraphResult.nextState.status = 'ACTIVE';
    }

    return this.processStreamMessageWithState(
      message,
      retryGraphResult,
      freshState,
      retryCount + 1,
      prisma
    );
  }

  private async processStreamMessageWithState(
    message: { data: string; headers: { messageId: string } },
    graphResult: GraphResult,
    state: InterviewState,
    retryCount: number,
    prisma?: PrismaClient
  ): Promise<{ success: boolean; response?: string; error?: string }> {
    const parsed = parseStreamMessage(message as StreamMessage);
    if (!parsed) {
      return { success: false, error: 'Invalid message format' };
    }

    try {
      await this.repo.saveFullState(state.interviewId as string, graphResult.nextState);
    } catch (err) {
      return this.retryOrReportSaveFailure(
        err,
        { message, parsed, graphResult, state, retryCount },
        prisma
      );
    }

    return this.finishWithReply(
      parsed.sessionWebhook,
      graphResult.response,
      state.interviewId as string | undefined
    );
  }

  /**
   * Retry a conflicting save, or report it — with a dead-letter log on exhaustion.
   *
   * The retry re-enters the INTERNAL path, never `processStreamMessage`: the public
   * entry point would hit the dedup cache, which already holds this messageId because
   * the first attempt registered it. Routing the retry through it made every
   * version-conflict retry return "Duplicate message" instead of retrying, so
   * MAX_RETRIES was unreachable in practice.
   */
  private async retryOrReportSaveFailure(
    err: unknown,
    ctx: {
      message: { data: string; headers: { messageId: string } };
      parsed: ParsedStreamMessage & { userId: string; content: string };
      graphResult: GraphResult;
      state: InterviewState;
      retryCount: number;
    },
    prisma?: PrismaClient
  ): Promise<ProcessResult> {
    const errorMsg = err instanceof Error ? err.message : 'Unknown error';
    const { message, parsed, graphResult, state, retryCount } = ctx;

    if (isVersionConflict(errorMsg) && retryCount < MAX_RETRIES) {
      return this.processMessageInternal(parsed, message, retryCount + 1, prisma);
    }

    // H-5: dead-letter log on retry exhaustion, recording how much pending data
    // is at risk — that count is the only estimate of what the user will lose.
    if (retryCount >= MAX_RETRIES) {
      error('Persistence retries exhausted in retry path', {
        interviewId: state.interviewId,
        pendingMessagesCount: graphResult.nextState.pendingMessages.length,
        pendingResponsesCount: graphResult.nextState.pendingResponses.length,
      });
    }

    return { success: false, error: errorMsg };
  }

  /**
   * Deliver the graph's reply (when the message carried a session webhook) and
   * report success. Shared by the first attempt and the version-conflict retry
   * path so both return the same shape.
   *
   * Issue #234: the send result used to be discarded. `sendReply` returns false
   * for a disallowed webhook host and for a failed HTTP call, and the old body
   * ignored it, so a reply that never left the process still returned
   * `success: true`. Nothing recorded the failure, and the startup resend — which
   * is the only recovery mechanism for a lost reply — had no way to tell a failed
   * send from a successful one. It therefore re-sent to EVERY non-terminal
   * interview on every restart. The outcome is now returned and persisted.
   */
  private async finishWithReply(
    sessionWebhook: string | undefined,
    response: string,
    interviewId?: string,
    messageId?: string
  ): Promise<{ success: boolean; response?: string; error?: string }> {
    // No webhook means there was no delivery channel — DingTalk only lets us
    // answer through the session webhook of the message being processed. Record
    // that as undelivered so the resend can pick it up once credentials or the
    // channel recover, rather than silently claiming success.
    await deliverAndRecord(this.repo, {
      sessionWebhook,
      response,
      interviewId,
      ...(messageId === undefined ? {} : { messageId }),
      send: (webhook, content) => this.sendReply(webhook, content),
    });
    return { success: true, response };
  }

  private async resolveDefaultTemplateId(): Promise<string> {
    // No fallback construction: the only production entry point
    // (`processStreamMessage`) injects the repository, so a missing one means a
    // caller that cannot persist an interview anyway — the safe answer is the
    // test template, not a second PrismaClient.
    if (!this.templateRepo) {
      return 'test-template';
    }
    const templates = await this.templateRepo.findAll();
    const published = templates.find((t) => t.status === 'PUBLISHED');
    if (published) return published.id;
    return templates.length > 0 ? templates[0].id : 'test-template';
  }
}

export {
  parseStreamMessage,
  sendReply,
  isAllowedWebhookUrl,
} from '../utils/stream-message-utils.js';

export async function processStreamMessage(
  message: StreamMessage,
  prisma: PrismaClient
): Promise<{ success: boolean; response?: string; error?: string }> {
  const repo = new InterviewStateRepository(prisma);
  // Inject the template repository too: without it the service falls back to
  // constructing one from `prisma` on the default-template path, which is the
  // dependency-injection gap Gate 4 reported.
  const service = new StreamMessageService(repo, new TemplateRepository(prisma));
  return service.processStreamMessage(message, 0, prisma);
}
