// @no-test-required: covered by tests/plans-api.test.ts, tests/interview-plan-members-phone.test.ts and tests/admin-plan-route-csrf.test.ts
import type { FastifyInstance, preHandlerAsyncHookHandler } from 'fastify';
import { z } from 'zod';
import type { InterviewPlanRepository } from '../repositories/interview-plan.repository.js';
import type { AddMemberInput } from '../services/interview-plan-members.service.js';
import {
  InterviewNotFoundError,
  type InterviewPlanService,
  InvalidMemberInputError,
  InvalidStateError,
  MemberConflictError,
  MemberNotFoundError,
  PlanNotFoundError,
} from '../services/interview-plan.service.js';

const addMemberSchema = z
  .object({
    userId: z.string().min(1).optional(),
    phone: z
      .string()
      .regex(/^[\d\s+\-()]+$/, 'Invalid phone format')
      .optional(),
    name: z.string().min(1).optional(),
  })
  .refine((data) => data.userId !== undefined || data.phone !== undefined, {
    message: 'Either userId or phone is required',
    path: ['userId', 'phone'],
  });

const remindSchema = z.object({
  interviewId: z.string().min(1).optional(),
});

/**
 * Error class -> HTTP status, plus whether the class's own message is safe to show.
 *
 * The rows carry a fixed message where the class name must not leak internals (a
 * missing plan says "not found" rather than echoing back the id), and `null` where
 * the thrown message IS the useful thing to say (a validation conflict reads
 * differently from a state conflict).
 */
const PLAN_ERROR_STATUS: ReadonlyArray<{
  errorClass: new (...args: never[]) => Error;
  status: number;
  message: string | null;
}> = [
  { errorClass: PlanNotFoundError, status: 404, message: '访谈计划不存在或已被删除' },
  { errorClass: InterviewNotFoundError, status: 404, message: '访谈记录不存在或已被删除' },
  { errorClass: MemberNotFoundError, status: 404, message: '成员不存在或已被删除' },
  { errorClass: MemberConflictError, status: 409, message: null },
  { errorClass: InvalidStateError, status: 400, message: null },
  { errorClass: InvalidMemberInputError, status: 400, message: null },
];

/**
 * How to answer a service-layer error.
 *
 * Anything unrecognised becomes 502 rather than 500: these errors come from a
 * service boundary, so an unclassified throw almost always means a dependency
 * failed, and "bad gateway" tells the operator where to look.
 */
function mapServiceErrorToStatus(err: unknown): { status: number; message: string } {
  const row = PLAN_ERROR_STATUS.find(({ errorClass }) => err instanceof errorClass);
  if (row) return { status: row.status, message: row.message ?? ownMessage(err) };
  return { status: 502, message: ownMessage(err) };
}

/** The thrown error's message, or a generic fallback for a non-Error throw. */
function ownMessage(err: unknown): string {
  return err instanceof Error ? err.message : '服务异常，请稍后重试';
}

/**
 * The optional member fields for `addMember`.
 *
 * Built key-by-key so an ABSENT field stays absent. Passing `undefined` explicitly
 * would make "no phone given" indistinguishable from "phone cleared", and the
 * service treats those differently.
 */
function memberInput(input: {
  userId?: string | null | undefined;
  phone?: string | null | undefined;
  name?: string | null | undefined;
}): AddMemberInput {
  return {
    ...(input.userId != null ? { userId: input.userId } : {}),
    ...(input.phone != null ? { phone: input.phone } : {}),
    ...(input.name != null ? { name: input.name } : {}),
  };
}

export interface PlanMembersRoutesOptions {
  planService: InterviewPlanService;
  interviewPlanRepo: InterviewPlanRepository;
  browserPlanMutationGuard: preHandlerAsyncHookHandler;
}

/**
 * Answer a member-route failure with the mapped status and message.
 *
 * Shared by add/remove/remind so the error-to-status table has one consumer
 * per route shape instead of three copies of the same catch.
 */
function replyWithServiceError(
  err: unknown,
  reply: { status: (code: number) => { send: (body: unknown) => unknown } }
): unknown {
  const { status, message } = mapServiceErrorToStatus(err);
  return reply.status(status).send({ error: message });
}

/**
 * The member and reminder endpoints of the plan API.
 *
 * Split out of `interviewPlanRoutes` because they share the error-to-status
 * mapping and member schema; the rest of the plan routes stay in `plans.ts`.
 */
export async function registerPlanMemberRoutes(
  fastify: FastifyInstance,
  opts: PlanMembersRoutesOptions
): Promise<void> {
  const { planService, browserPlanMutationGuard } = opts;
  const preHandler = { preHandler: browserPlanMutationGuard };

  fastify.post('/api/plans/:id/members', preHandler, async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = addMemberSchema.safeParse(request.body);
    if (!parsed.success) {
      const messages = parsed.error.issues.map((issue) => issue.message).join('；');
      return reply.status(400).send({ error: `输入格式错误：${messages}` });
    }
    try {
      return await planService.addMember(id, memberInput(parsed.data));
    } catch (e) {
      return replyWithServiceError(e, reply);
    }
  });

  fastify.delete('/api/plans/:id/members/:interviewId', preHandler, async (request, reply) => {
    const { id, interviewId } = request.params as { id: string; interviewId: string };
    try {
      await planService.removeMember(id, interviewId);
      return { status: 'removed' };
    } catch (e) {
      return replyWithServiceError(e, reply);
    }
  });

  fastify.post('/api/plans/:id/remind', preHandler, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { interviewId } = remindSchema.parse(request.body ?? {});
    try {
      return await planService.sendReminder(id, interviewId);
    } catch (e) {
      return replyWithServiceError(e, reply);
    }
  });
}
