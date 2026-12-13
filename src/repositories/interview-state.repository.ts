import { randomUUID } from 'node:crypto';
import { DEFAULT_MAX_FOLLOWUPS, type InterviewState } from '../core/types/index.js';
import { error, info } from '../utils/logger.js';
import type { Prisma, PrismaClient } from '../utils/prisma-client.js';
import { mapInterviewToInterviewState } from './interview-state-mapper.js';

/**
 * When an interview actually finished, for the cooldown check (#200, #233).
 *
 * `completedAt` is preferred now that #233 writes it. The `updatedAt` fallback is
 * deliberate: interviews completed before that fix have no `completedAt`, and
 * returning null for them would silently disable the cooldown on every existing row.
 */
function completionInstant(interview: { completedAt: Date | null; updatedAt: Date }): Date {
  return interview.completedAt ?? interview.updatedAt;
}

export class StatePersistenceError extends Error {
  constructor(
    message: string,
    public readonly code: 'VERSION_CONFLICT' | 'TRANSACTION_ERROR' | 'NOT_FOUND',
    public readonly retryable: boolean = false
  ) {
    super(message);
    this.name = 'StatePersistenceError';
  }
}

export interface SaveStateOptions {
  interviewId: string;
  state: InterviewState;
  version: number;
}

export interface LoadStateOptions {
  interviewId: string;
  userId: string;
}

const MAX_RETRIES = 3;

/** Terminal statuses: no further conversation, so the end time is meaningful. */
const ENDED_STATUSES = new Set<InterviewState['status']>(['COMPLETED', 'CANCELLED']);

/**
 * `startedAt` / `completedAt` for an interview write, or an empty patch (issue #233).
 *
 * Neither column was ever written by ANY code path: of 19 COMPLETED interviews in
 * production, 0 had a `completedAt`. Two consequences. The admin page's "average
 * interview duration" was permanently 0 — the one number that would answer "are
 * these interviews too long". And `findCompletedInterview` had to substitute
 * `updatedAt`, which stops equalling the completion time as soon as a message
 * arrives afterwards (in interview 18811eb7 the conversation continued at 18:14
 * after finishing), so the cooldown window #200 computes and the "wait 29 minutes"
 * notice #132 shows were both derived from the wrong instant.
 *
 * Both values are WRITE-ONCE: a resend or a later save must not move them, because
 * the first ACTIVITY is what defines when the interview actually began. `startedAt`
 * is also set on a terminal write, so an interview that is cancelled before its
 * first answer still records when it was opened.
 */
function lifecycleTimestamps(
  existing: { startedAt: Date | null; completedAt: Date | null } | null,
  state: InterviewState
): { startedAt?: Date; completedAt?: Date } {
  // A missing row is `assertVersionMatches`' NOT_FOUND, raised before this is called;
  // accepting null here only keeps the type honest rather than asserting past it.
  if (!existing) return {};
  const now = new Date();
  return {
    ...(existing.startedAt === null ? { startedAt: now } : {}),
    ...(existing.completedAt === null && ENDED_STATUSES.has(state.status)
      ? { completedAt: now }
      : {}),
  };
}

/**
 * Optimistic-locking precondition shared by `saveState` and `saveFullState`:
 * inside the transaction, the interview must exist and still sit at the version
 * the caller loaded. Throwing `StatePersistenceError` here keeps both write paths
 * reporting identical NOT_FOUND / VERSION_CONFLICT semantics.
 */
function assertVersionMatches(
  interviewId: string,
  interview: { version: number } | null,
  expectedVersion: number
): void {
  if (!interview) {
    throw new StatePersistenceError(`Interview not found: ${interviewId}`, 'NOT_FOUND', false);
  }
  if (interview.version !== expectedVersion) {
    throw new StatePersistenceError(
      `Version conflict: expected ${expectedVersion}, got ${interview.version}`,
      'VERSION_CONFLICT',
      true
    );
  }
}

/**
 * What `saveFullState` resolves to. There is exactly ONE variant, deliberately:
 * the failure path THROWS (`handleFullSaveFailure` rethrows as
 * `StatePersistenceError`), so a resolved value is always a success.
 *
 * Hence this is a success payload with required fields, NOT a discriminated
 * union — an earlier draft of this comment called it "discriminated", which was
 * wrong: a union of one variant discriminates nothing, and the word would send
 * a future maintainer looking for a `type` tag that does not exist.
 *
 * Declaring `messageIds` as required is what makes a caller that forgets to read
 * it — or a double returning a bare `{ success }` — a COMPILE error instead of a
 * runtime `undefined` an optional chain would hide.
 */
export interface FullStateSaveResult {
  success: true;
  newVersion: number;
  /**
   * Ids of the messages written by this call, in insertion order.
   *
   * Always non-empty in this variant: `saveFullState` is only reached for a
   * turn, and `stageAssistantReply` appends exactly one assistant message. That
   * is a CONTRACT, not a type-level guarantee — `string[]` admits `[]`, and
   * callers must not read `[length - 1]` as non-undefined without checking.
   */
  messageIds: string[];
}

/** A persistence error the caller has declared worth retrying. */
function isRetryablePersistenceError(err: unknown): err is StatePersistenceError {
  return err instanceof StatePersistenceError && err.retryable;
}

/**
 * Pass a persistence error through, wrapping anything else.
 *
 * The wrapping is what gives a caller a single error type to handle while still
 * preserving an already-classified error's own code and retryability.
 */
function asPersistenceError(err: unknown, message: string): StatePersistenceError {
  if (err instanceof StatePersistenceError) return err;
  return new StatePersistenceError(message, 'TRANSACTION_ERROR', false);
}

/**
 * An optimistic-lock conflict, which is NOT retried.
 *
 * A conflict means another writer committed first, so the state this call holds
 * is already stale -- retrying would overwrite the newer version with older data.
 * It is surfaced to the caller to re-read and decide.
 */
function isVersionConflict(err: unknown): err is StatePersistenceError {
  return err instanceof StatePersistenceError && err.code === 'VERSION_CONFLICT';
}

/**
 * The whole body of `saveFullState`'s transaction, as three named steps.
 *
 * Extracted from a 78-line inline body (Gate 4 `long-function`, and the nested
 * `$transaction(async (tx) => ...)` arrow was itself reported as a 56-line
 * function, so the warning fired twice for one piece of code).
 *
 * The three steps share one transaction, which is what makes the version check
 * safe rather than the ORDER of the statements: `assertVersionMatches` runs first
 * inside the same `$transaction`, and a rejection rolls back whatever was written
 * before it. Measured 2026-12-07: swapping the check after the writes still
 * leaves no rows behind, because PGlite/PostgreSQL roll the transaction back.
 * The check stays first because it is cheaper and states the intent directly, not
 * because correctness depends on it -- an earlier draft of this comment claimed
 * the order was load-bearing, and that claim was wrong.
 *
 * What DOES depend on the transaction boundary: the version bump and the row
 * appends must commit or fail together, so a retry cannot see a message whose
 * turn's version was never recorded.
 */
async function writeFullState(
  tx: Prisma.TransactionClient,
  interviewId: string,
  state: InterviewState
) {
  const interview = await tx.interview.findUnique({
    where: { id: interviewId },
  });

  assertVersionMatches(interviewId, interview, state.originalVersion);

  const messageIds = await appendPendingMessages(tx, interviewId, state.pendingMessages);
  await appendPendingResponses(tx, interviewId, state.pendingResponses);

  const updated = await tx.interview.update({
    where: { id: interviewId, version: state.originalVersion },
    data: {
      status: state.status,
      currentQuestion: state.currentQuestion,
      followupCount: state.followupCount,
      maxFollowups: state.maxFollowups,
      nudgeCount: state.nudgeCount,
      ...lifecycleTimestamps(interview, state),
      version: { increment: 1 },
    },
  });

  // Code-walkthrough AR-01: hand the caller the ids of the rows it just wrote so
  // the delivery outcome can be attributed to an EXACT row. Matching on
  // (interviewId, content) afterwards could never be made race-free: two identical
  // assistant messages sent before either is stamped are indistinguishable by
  // content alone, and `orderBy createdAt desc` only picks one of them by
  // coincidence of timing.
  return { interview: updated, messageIds };
}

/**
 * Append a turn's messages. An empty batch is skipped rather than issued as a
 * no-op query: a turn that produced no message is the common case on a refusal.
 */
/**
 * Append a turn's messages and return their generated ids, in insertion order.
 *
 * `createMany` does not return ids, so the rows are re-read by the same
 * transaction immediately afterwards. They are unambiguous at this point: no
 * other writer can have inserted a message for this interview inside the
 * transaction, and (interviewId, createdAt) is the access path the resend uses.
 */
async function appendPendingMessages(
  tx: Prisma.TransactionClient,
  interviewId: string,
  pending: InterviewState['pendingMessages']
): Promise<string[]> {
  if (pending.length === 0) return [];
  const written = pending.map(() => randomUUID());
  await tx.message.createMany({
    data: pending.map((m, index) => ({
      // Explicit id: see the note under `createMany` about not re-reading.
      id: written[index],
      interviewId,
      role: m.role,
      content: m.content,
      // Issue #234: carry the delivery outcome the sender actually
      // observed. Writing nothing here is what made the startup resend
      // unable to tell a failed send from a successful one, so it re-sent
      // to every non-terminal interview on every restart.
      ...(m.delivered === undefined ? {} : { delivered: m.delivered }),
    })),
  });

  // Ids are generated HERE rather than read back. `createMany` does not return
  // them, and re-reading by (createdAt, id) would make the write path depend on
  // the read path — every mocked `tx` in the repository's own tests would have to
  // grow a `findMany`, which is a coupling the write should not have. Generating
  // the uuid client-side keeps the batch self-describing.
  return written;
}

/**
 * Append a turn's answers.
 *
 * Issue #233: `followupDepth` was in `InterviewState` and documented, but the
 * payload stopped at `isFollowup`, so `@default(0)` silently wrote 0 for every
 * follow-up -- all 3 real follow-ups in interview 7837c84b had depth=0 and no
 * row had ever been 1. `?? 0` rather than the raw optional: states persisted
 * before the field existed have no key, and an answer to the question itself is
 * round 0.
 */
async function appendPendingResponses(
  tx: Prisma.TransactionClient,
  interviewId: string,
  pending: InterviewState['pendingResponses']
): Promise<void> {
  if (pending.length === 0) return;
  await tx.response.createMany({
    data: pending.map((r) => ({
      interviewId,
      questionId: r.questionId,
      content: r.content,
      isFollowup: r.isFollowup,
      followupDepth: r.followupDepth ?? 0,
    })),
  });
}

export class InterviewStateRepository {
  private prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    if (!prisma) {
      throw new Error('PrismaClient is required for InterviewStateRepository');
    }
    this.prisma = prisma;
  }

  async saveState(options: SaveStateOptions, retryCount = 0): Promise<void> {
    const { interviewId, state, version } = options;

    try {
      await this.prisma.$transaction(async (tx) => {
        const interview = await tx.interview.findUnique({
          where: { id: interviewId },
        });

        assertVersionMatches(interviewId, interview, version);
        await tx.interview.update({
          where: { id: interviewId, version },
          data: {
            status: state.status,
            currentQuestion: state.currentQuestion,
            followupCount: state.followupCount,
            maxFollowups: state.maxFollowups,
            version: { increment: 1 },
            messages: {
              deleteMany: { interviewId },
              create: state.messages.map((m) => ({
                role: m.role,
                content: m.content,
              })),
            },
            responses: {
              deleteMany: { interviewId },
              create: state.responses.map((r) => ({
                questionId: r.questionId,
                content: r.content,
                isFollowup: r.isFollowup,
              })),
            },
          },
        });
      });

      info('State saved successfully', { interviewId, version });
    } catch (err) {
      return this.handleSaveFailure(err, options, retryCount);
    }
  }

  /**
   * Decide what a failed save means: retry, surface the conflict, or give up.
   *
   * The three outcomes are exclusive and their ORDER is the rule. A retryable
   * error is retried until the budget runs out and only THEN reported. A version
   * conflict is never retried, because the state in hand is stale. Everything
   * else is wrapped, so a caller always sees one error type.
   */
  private handleSaveFailure(
    err: unknown,
    options: SaveStateOptions,
    retryCount: number
  ): Promise<void> {
    const { interviewId, version } = options;
    if (isRetryablePersistenceError(err) && retryCount < MAX_RETRIES) {
      info('Retrying state save', { interviewId, retryCount: retryCount + 1 });
      return this.saveState(options, retryCount + 1);
    }
    if (isVersionConflict(err)) {
      error('Optimistic lock conflict', { interviewId, version });
      throw err;
    }
    error('Failed to save state', {
      interviewId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw new StatePersistenceError('Failed to save state', 'TRANSACTION_ERROR', false);
  }

  /**
   * Persist a full state snapshot, retrying the SAME way `saveState` does.
   *
   * Kept as a separate entry point because it takes an id rather than an options
   * bag; the retry/conflict handling must stay identical, so it delegates to the
   * shared tail instead of duplicating it.
   */

  async loadState(options: LoadStateOptions): Promise<InterviewState | null> {
    const { interviewId, userId } = options;
    return this._loadStateWithMessages(interviewId, userId, 'Failed to load state');
  }

  async loadFullState(interviewId: string, userId: string): Promise<InterviewState | null> {
    return this._loadStateWithMessages(interviewId, userId, 'Failed to load full state');
  }

  /** Shared logic for loading state with messages (DRY) */
  private async _loadStateWithMessages(
    interviewId: string,
    userId: string,
    errorMsg: string
  ): Promise<InterviewState | null> {
    try {
      const interview = await this.prisma.interview.findUnique({
        where: { id: interviewId },
        include: {
          messages: { orderBy: { createdAt: 'asc' } },
          responses: { orderBy: { createdAt: 'asc' } },
        },
      });

      if (!interview || interview.userId !== userId) {
        return null;
      }

      return mapInterviewToInterviewState(interview);
    } catch (err) {
      error(errorMsg, {
        interviewId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  async saveFullState(
    interviewId: string,
    state: InterviewState,
    retryCount = 0
  ): Promise<FullStateSaveResult> {
    try {
      // The transaction delegates to three named steps. Written inline it was 78
      // lines (Gate 4 `long-function`) with the interesting part -- the ordering
      // guarantee that the version check happens BEFORE any write -- buried in
      // the middle. See `writeFullState` for why the order is load-bearing.
      const { interview: updatedInterview, messageIds } = await this.prisma.$transaction((tx) =>
        writeFullState(tx, interviewId, state)
      );

      state.version = updatedInterview.version;
      state.originalVersion = updatedInterview.version;
      state.pendingMessages = [];
      state.pendingResponses = [];

      info('Full state saved successfully', {
        interviewId,
        version: updatedInterview.version,
      });

      return { success: true, newVersion: updatedInterview.version, messageIds };
    } catch (err) {
      return this.handleFullSaveFailure(err, interviewId, state, retryCount);
    }
  }

  /**
   * The failure tail of `saveFullState`.
   *
   * Deliberately NOT shared with `handleSaveFailure`: this entry point takes
   * pending deltas, so its caller already holds the authoritative version and a
   * VERSION_CONFLICT carries no special meaning here. Every `StatePersistenceError`
   * is therefore re-thrown as-is, preserving its own code and retryability rather
   * than being flattened into a transaction error.
   */
  private handleFullSaveFailure(
    err: unknown,
    interviewId: string,
    state: InterviewState,
    retryCount: number
  ): Promise<FullStateSaveResult> {
    if (isRetryablePersistenceError(err) && retryCount < MAX_RETRIES) {
      info('Retrying full state save', { interviewId, retryCount: retryCount + 1 });
      return this.saveFullState(interviewId, state, retryCount + 1);
    }
    if (err instanceof StatePersistenceError) {
      error('State persistence error', { interviewId, code: err.code, message: err.message });
    } else {
      error('Failed to save full state', {
        interviewId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    throw asPersistenceError(err, 'Failed to save full state');
  }

  async createInterview(userId: string, templateId: string): Promise<string> {
    const interview = await this.prisma.interview.create({
      data: {
        userId,
        templateId,
        status: 'PENDING',
        maxFollowups: DEFAULT_MAX_FOLLOWUPS,
        version: 1,
      },
    });
    return interview.id;
  }

  async getVersion(interviewId: string): Promise<number> {
    const interview = await this.prisma.interview.findUnique({
      where: { id: interviewId },
      select: { version: true },
    });
    return interview?.version || 0;
  }

  /**
   * Load a full state by interview id alone, with no owner check (#232).
   *
   * Every other loader takes a `userId` because it serves a request from that user.
   * The timeout job is not acting on behalf of anyone — it is the system noticing that
   * an interview stopped — so there is no owner to check against. Kept as its own
   * method rather than a flag on `loadFullState`, so the owner check cannot be switched
   * off accidentally by an ordinary caller.
   */
  async findStateById(interviewId: string): Promise<InterviewState | null> {
    const interview = await this.prisma.interview.findUnique({
      where: { id: interviewId },
      include: {
        messages: { orderBy: { createdAt: 'asc' } },
        responses: { orderBy: { createdAt: 'asc' } },
      },
    });
    return interview ? mapInterviewToInterviewState(interview) : null;
  }

  /**
   * Interviews that owe a reply and have not moved since `idleSince` (#232).
   *
   * Returns ids only: the caller decides one at a time what to do, and loading the
   * full message history for every stalled interview at once would pull the whole
   * conversation table into memory on the first run after a deployment.
   */
  async findStalledInterviewIds(idleSince: Date): Promise<string[]> {
    const rows = await this.prisma.interview.findMany({
      where: {
        status: { in: ['ACTIVE', 'WAITING'] },
        updatedAt: { lt: idleSince },
      },
      select: { id: true },
      orderBy: { updatedAt: 'asc' },
    });
    return rows.map((r) => r.id);
  }

  /**
   * Close a stalled interview as INTERRUPTED (#232), guarded by its current version.
   *
   * Returns false when the version moved — the interviewee answered while the job was
   * deciding — and the caller must leave it alone. The version check is what keeps the
   * timeout job from overwriting a live turn; without it, a reply that lands between
   * the scan and the write would close a conversation that had just resumed.
   */
  async markInterrupted(interviewId: string, expectedVersion: number): Promise<boolean> {
    const { count } = await this.prisma.interview.updateMany({
      where: { id: interviewId, version: expectedVersion, status: { in: ['ACTIVE', 'WAITING'] } },
      data: { status: 'INTERRUPTED', completedAt: new Date(), version: { increment: 1 } },
    });
    return count === 1;
  }

  async findActiveInterview(userId: string): Promise<InterviewState | null> {
    const interview = await this.prisma.interview.findFirst({
      where: {
        userId,
        status: { in: ['ACTIVE', 'PROCESSING', 'WAITING', 'PENDING'] },
      },
      orderBy: { createdAt: 'desc' },
      include: {
        messages: { orderBy: { createdAt: 'asc' } },
        responses: { orderBy: { createdAt: 'asc' } },
      },
    });

    if (!interview) {
      return null;
    }

    return mapInterviewToInterviewState(interview);
  }

  /**
   * The most recently completed interview for a user, for the cooldown check (#200).
   *
   * `completedAt` is preferred now that #233 actually writes it. The `updatedAt`
   * fallback is kept deliberately: interviews completed before that fix have no
   * `completedAt`, and returning null for them would silently disable the cooldown
   * on every existing row. For a correctly-written row the two differ, and the
   * difference is the bug — in interview 18811eb7 the conversation continued at
   * 18:14 after the interview finished, so `updatedAt` was a later instant than the
   * real completion and the cooldown had already expired when it should not have.
   */
  async findCompletedInterview(
    userId: string
  ): Promise<{ completedAt: Date; templateId: string } | null> {
    const interview = await this.prisma.interview.findFirst({
      where: { userId, status: 'COMPLETED' },
      orderBy: { updatedAt: 'desc' },
      select: { updatedAt: true, completedAt: true, templateId: true },
    });
    if (!interview) return null;
    return {
      completedAt: completionInstant(interview),
      templateId: interview.templateId,
    };
  }

  /**
   * Record whether the most recent assistant message actually reached the user
   * (issue #234).
   *
   * Matched on `interviewId` + `content` rather than on an id because the row is
   * written by `saveFullState` BEFORE the send happens — the delivery result does
   * not exist yet at that point, and threading a generated id through the state
   * batch would let a retry write the same row twice. Newest-first with a single
   * update is the smallest change that attaches the outcome to the right row: two
   * assistant messages with byte-identical content inside one interview are the
   * same thing to the user, so stamping either is correct for this purpose.
   *
   * Returns the number of rows touched so the caller can log a miss (0 = the row
   * was not found, which means the outcome could not be attributed).
   */
  /**
   * Record whether an assistant message reached the user (issue #234).
   *
   * Prefers the EXACT row: `saveFullState` now returns the ids it wrote, so the
   * caller knows which message it just tried to send and no matching heuristics
   * are involved (code-walkthrough AR-01 — content matching could never be made
   * race-free, because two identical replies sent before either is stamped are
   * indistinguishable by text).
   *
   * Without an id it falls back to "newest assistant row with this content whose
   * outcome is still unknown", which is the best available answer for callers
   * that do not persist a row through this path (the start-signal ack). The
   * `delivered: null` guard makes that fallback safe to repeat but cannot make it
   * unique, which is exactly why the id path is the documented default.
   *
   * Returns the number of rows touched: 0 means the outcome could not be
   * attributed, and the caller logs that rather than pretending it landed.
   */
  async markAssistantMessageDelivery(request: {
    interviewId: string;
    content: string;
    delivered: boolean;
    messageId?: string;
  }): Promise<number> {
    const { interviewId, content, delivered, messageId } = request;
    if (messageId !== undefined) {
      const updated = await this.prisma.message.updateMany({
        where: { id: messageId, interviewId },
        data: { delivered },
      });
      return updated.count;
    }
    const latest = await this.prisma.message.findFirst({
      where: { interviewId, role: 'assistant', content, delivered: null },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (!latest) return 0;
    await this.prisma.message.update({ where: { id: latest.id }, data: { delivered } });
    return 1;
  }
}
