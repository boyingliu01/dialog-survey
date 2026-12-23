import { randomUUID } from 'node:crypto';
import { DEFAULT_MAX_FOLLOWUPS, type InterviewState } from '../core/types/index.js';
import { type ConsentSnapshot, buildConsentSnapshotFromJson } from '../utils/consent-policy.js';
import { ACTIVE_INTERVIEW_STATUSES, isReservedAnonymousUserId } from '../utils/interview-status.js';
import { error, info } from '../utils/logger.js';
import type { Prisma, PrismaClient } from '../utils/prisma-client.js';
import { mapInterviewToInterviewState } from './interview-state-mapper.js';
import {
  type InterviewStateTimeoutRepository,
  createInterviewStateTimeoutRepository,
} from './interview-state-timeout.repository.js';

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

export interface ConsentSnapshotResult {
  interviewId: string;
  snapshot: ConsentSnapshot;
}

export interface AwaitingConsentRow {
  id: string;
  userId: string;
  templateId: string;
  consentSnapshot: unknown;
  version: number;
}

export interface TemplateCapture {
  id: string;
  version: number;
  content: string;
  status: string;
  name: string;
}

export interface CompleteConsentGrantInput {
  interviewId: string;
  templateId: string;
  templateCapture: TemplateCapture | null;
  snapshotVersion: string;
  question: string;
  now: Date;
}

export interface WithdrawalRow {
  id: string;
  status: string;
  userId: string;
  templateId: string;
  consentSnapshot: unknown;
}

const AUDIT_TTL_MS = 90 * 24 * 60 * 60 * 1000;

function compareWithdrawalTargets(
  a: { id: string; completedAt: Date | null; createdAt: Date },
  b: { id: string; completedAt: Date | null; createdAt: Date }
): number {
  const aTime = (a.completedAt ?? a.createdAt).getTime();
  const bTime = (b.completedAt ?? b.createdAt).getTime();
  if (aTime !== bTime) return bTime - aTime;
  return b.id.localeCompare(a.id);
}

function templateCaptureDiffers(
  current: { version: number; content: string; status: string } | null,
  capture: TemplateCapture
): boolean {
  if (!current) return true;
  return (
    current.version !== capture.version ||
    current.content !== capture.content ||
    current.status !== capture.status
  );
}

export interface LoadStateOptions {
  interviewId: string;
  userId: string;
}

/**
 * M1a (#289): validate a strategy value at the persistence boundary. Only an
 * integer 1-10 is stored; anything else (including undefined/null, numbers out
 * of range, fractions, strings, NaN) becomes NULL.
 */
export function normalizeStrategyForStorage(value: unknown): number | null {
  if (typeof value !== 'number') return null;
  return Number.isInteger(value) && value >= 1 && value <= 10 ? value : null;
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
      ...(state.ratingPromptedAt
        ? { ratingPromptedAt: interview?.ratingPromptedAt ?? state.ratingPromptedAt }
        : {}),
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
      strategy: normalizeStrategyForStorage(r.strategy),
    })),
  });
}

export class InterviewStateRepository {
  private prisma: PrismaClient;
  /** Read/write slice used by the timeout sweep (#232). */
  readonly timeout: InterviewStateTimeoutRepository;

  constructor(prisma: PrismaClient) {
    if (!prisma) {
      throw new Error('PrismaClient is required for InterviewStateRepository');
    }
    this.prisma = prisma;
    this.timeout = createInterviewStateTimeoutRepository(prisma);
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
                strategy: normalizeStrategyForStorage(r.strategy),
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
    const created = await this.createInterviewWithSnapshot(userId, templateId);
    return created.interviewId;
  }

  async createInterviewWithSnapshot(
    userId: string,
    templateId: string
  ): Promise<ConsentSnapshotResult> {
    if (isReservedAnonymousUserId(userId)) {
      throw new Error('Reserved anonymous userId cannot create an interview');
    }
    const content = await this.findTemplateContentSafe(templateId);
    const snapshot = buildConsentSnapshotFromJson(content);
    const interview = await this.prisma.interview.create({
      data: {
        userId,
        templateId,
        status: 'AWAITING_CONSENT',
        consentSnapshot: snapshot as unknown as Prisma.InputJsonValue,
        consentVersion: snapshot.version,
        maxFollowups: DEFAULT_MAX_FOLLOWUPS,
        version: 1,
      },
    });
    return { interviewId: interview.id, snapshot };
  }

  private async findTemplateContentSafe(templateId: string): Promise<string | undefined> {
    const candidate = this.prisma as unknown as {
      template?: {
        findUnique?: (args: unknown) => Promise<{ content?: string } | null>;
      };
    };
    if (typeof candidate.template?.findUnique !== 'function') return undefined;
    const template = await candidate.template.findUnique({
      where: { id: templateId },
      select: { content: true },
    });
    return template?.content;
  }

  async findAwaitingConsentInterview(userId: string): Promise<AwaitingConsentRow | null> {
    return this.prisma.interview.findFirst({
      where: { userId, status: 'AWAITING_CONSENT' },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        userId: true,
        templateId: true,
        consentSnapshot: true,
        version: true,
      },
    });
  }

  async getTemplateCapture(templateId: string): Promise<TemplateCapture | null> {
    return this.prisma.template.findUnique({
      where: { id: templateId },
      select: { id: true, version: true, content: true, status: true, name: true },
    });
  }

  async completeConsentGrant(input: CompleteConsentGrantInput): Promise<{ messageId: string }> {
    return this.prisma.$transaction(async (tx) => {
      await this.assertTemplateUnchanged(tx, input.templateId, input.templateCapture);
      const updated = await tx.interview.updateMany({
        where: { id: input.interviewId, status: 'AWAITING_CONSENT' },
        data: {
          status: 'ACTIVE',
          consentAt: input.now,
          withdrawalRequestedAt: null,
          currentQuestion: 0,
          version: { increment: 1 },
        },
      });
      if (updated.count !== 1) throw new Error('Consent state changed before commit');
      const message = await tx.message.create({
        data: { interviewId: input.interviewId, role: 'assistant', content: input.question },
      });
      await tx.auditLog.create({
        data: {
          action: 'CONSENT_GRANTED',
          entityType: 'Interview',
          entityId: input.interviewId,
          userId: null,
          details: JSON.stringify({ version: input.snapshotVersion }),
          expiresAt: new Date(input.now.getTime() + AUDIT_TTL_MS),
        },
      });
      return { messageId: message.id };
    });
  }

  private async assertTemplateUnchanged(
    tx: Prisma.TransactionClient,
    templateId: string,
    capture: TemplateCapture | null
  ): Promise<void> {
    const current = await tx.template.findUnique({
      where: { id: templateId },
      select: { version: true, content: true, status: true },
    });
    if (!capture) {
      if (current) throw new Error('Template appeared during consent acceptance');
      return;
    }
    if (templateCaptureDiffers(current, capture)) {
      throw new Error('Template changed during consent acceptance');
    }
  }

  async declineConsent(interviewId: string): Promise<boolean> {
    const updated = await this.prisma.interview.updateMany({
      where: { id: interviewId, status: 'AWAITING_CONSENT' },
      data: {
        status: 'CANCELLED',
        consentAt: null,
        consentVersion: null,
        withdrawalRequestedAt: null,
        version: { increment: 1 },
      },
    });
    return updated.count === 1;
  }

  async findPendingWithdrawal(userId: string): Promise<{ id: string } | null> {
    return this.prisma.interview.findFirst({
      where: { userId, withdrawalRequestedAt: { not: null } },
      select: { id: true },
    });
  }

  async clearWithdrawalRequests(userId: string): Promise<number> {
    const updated = await this.prisma.interview.updateMany({
      where: { userId, withdrawalRequestedAt: { not: null } },
      data: { withdrawalRequestedAt: null },
    });
    return updated.count;
  }

  async findWithdrawalTarget(userId: string): Promise<{ id: string } | null> {
    const active = await this.prisma.interview.findFirst({
      where: { userId, status: { in: [...ACTIVE_INTERVIEW_STATUSES] } },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (active) return active;
    const terminal = await this.prisma.interview.findMany({
      where: { userId, status: { in: ['COMPLETED', 'INTERRUPTED', 'CANCELLED'] } },
      select: { id: true, completedAt: true, createdAt: true },
    });
    const sorted = [...terminal].sort(compareWithdrawalTargets);
    return sorted.length > 0 ? { id: sorted[0].id } : null;
  }

  async setWithdrawalRequest(userId: string, targetId: string, now: Date): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.interview.updateMany({
        where: { userId, withdrawalRequestedAt: { not: null } },
        data: { withdrawalRequestedAt: null },
      });
      const updated = await tx.interview.updateMany({
        where: { id: targetId, userId },
        data: { withdrawalRequestedAt: now },
      });
      if (updated.count !== 1) throw new Error('Withdrawal target disappeared');
    });
  }

  async findWithdrawalRow(interviewId: string): Promise<WithdrawalRow | null> {
    return this.prisma.interview.findUnique({
      where: { id: interviewId },
      select: {
        id: true,
        status: true,
        userId: true,
        templateId: true,
        consentSnapshot: true,
      },
    });
  }

  async confirmWithdrawal(
    interviewId: string,
    policy: 'delete' | 'anonymize',
    anonymized: string,
    now: Date
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.interview.findUnique({
        where: { id: interviewId },
        select: { id: true, status: true },
      });
      if (!row || row.status === 'WITHDRAWN')
        throw new Error('Withdrawal target no longer eligible');
      await tx.message.deleteMany({ where: { interviewId } });
      await tx.response.deleteMany({ where: { interviewId } });
      await tx.analysisReport.deleteMany({ where: { interviewId } });
      await tx.analysisFailure.deleteMany({ where: { interviewId } });
      if (policy === 'delete') {
        await tx.interview.delete({ where: { id: interviewId } });
      } else {
        await tx.interview.update({
          where: { id: interviewId },
          data: {
            status: 'WITHDRAWN',
            withdrawnAt: now,
            withdrawalRequestedAt: null,
            userId: anonymized,
            respondentRating: null,
            ratingPromptedAt: null,
            reportPath: null,
            currentQuestion: 0,
            followupCount: 0,
            nudgeCount: 0,
            sendError: null,
            version: { increment: 1 },
          },
        });
      }
      await tx.auditLog.create({
        data: {
          action: 'INTERVIEW_WITHDRAWN',
          entityType: 'Interview',
          entityId: interviewId,
          userId: null,
          details: JSON.stringify({ policy }),
          expiresAt: new Date(now.getTime() + AUDIT_TTL_MS),
        },
      });
    });
  }

  async getVersion(interviewId: string): Promise<number> {
    const interview = await this.prisma.interview.findUnique({
      where: { id: interviewId },
      select: { version: true },
    });
    return interview?.version || 0;
  }

  async findActiveInterview(userId: string): Promise<InterviewState | null> {
    const interview = await this.prisma.interview.findFirst({
      where: {
        userId,
        status: { in: [...ACTIVE_INTERVIEW_STATUSES] },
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
   * M1a (#288): the latest COMPLETED interview that persisted a rating
   * invitation, regardless of whether it has already been rated. The caller
   * decides whether its `respondentRating` is still null.
   */
  async findLatestPromptedInterview(userId: string): Promise<{
    id: string;
    userId: string;
    status: string;
    respondentRating: number | null;
  } | null> {
    return this.prisma.interview.findFirst({
      where: { userId, status: 'COMPLETED', ratingPromptedAt: { not: null } },
      orderBy: [{ ratingPromptedAt: 'desc' }, { id: 'desc' }],
      select: { id: true, userId: true, status: true, respondentRating: true },
    });
  }

  /**
   * M1a (#288): conditionally store a respondent rating on an unrated prompted
   * COMPLETED interview. Returns the number of updated rows (0 or 1); callers
   * never overwrite an existing rating.
   */
  async recordRespondentRating(id: string, userId: string, rating: number): Promise<number> {
    const result = await this.prisma.interview.updateMany({
      where: {
        id,
        userId,
        status: 'COMPLETED',
        ratingPromptedAt: { not: null },
        respondentRating: null,
      },
      data: { respondentRating: rating },
    });
    return result.count;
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
