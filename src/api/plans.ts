import type { FastifyInstance, preHandlerAsyncHookHandler } from 'fastify';
import { z } from 'zod';
import { createAdminMutationGuard } from '../middleware/admin-csrf.js';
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
import type { PlanStatus } from '../utils/prisma-client.js';
import { registerPlanImportRoutes } from './plan-import.js';

const createPlanSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  templateId: z.string().uuid(),
  targetDate: z.string().optional(),
  schedule: z.string().optional(),
});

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

const administrativePlanPostPattern =
  /^\/api\/plans\/[^/?]+\/(?:send|pause|resume|cancel|remind|members|import-(?:preview|commit)|interviews\/[^/?]+\/send)(?:\?.*)?$/;
const administrativePlanDeletePattern = /^\/api\/plans\/[^/?]+\/members\/[^/?]+(?:\?.*)?$/;

/**
 * Routes that mutate a plan administratively. Each entry pairs an HTTP method
 * with the URL pattern that, for that method only, designates a mutation.
 */
const ADMINISTRATIVE_PLAN_MUTATIONS: ReadonlyArray<{
  method: string;
  pattern: RegExp;
}> = [
  { method: 'POST', pattern: /^\/api\/plans(?:\?.*)?$/ },
  { method: 'PUT', pattern: /^\/api\/plans\/[^/?]+(?:\?.*)?$/ },
  { method: 'POST', pattern: administrativePlanPostPattern },
  { method: 'DELETE', pattern: administrativePlanDeletePattern },
];

export function isAdministrativePlanMutation(method: string, url: string): boolean {
  const matches = ADMINISTRATIVE_PLAN_MUTATIONS.filter((rule) => rule.method === method);
  return matches.some((rule) => rule.pattern.test(url));
}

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

/** True when the caller authenticated with an admin API key. */
function isAdminApiKey(request: { user?: { apiKeyId?: string; role?: string } }): boolean {
  return Boolean(request.user?.apiKeyId) && request.user?.role === 'admin';
}

/** The optional plan fields shared by the create and update endpoints. */
interface EditablePlanFields {
  description?: string | undefined;
  targetDate?: string | undefined;
  schedule?: string | undefined;
}

/**
 * An EMPTY targetDate means the field was cleared, not set to the epoch.
 *
 * A browser serialises an empty date input as `''`; passing that on would either
 * become an Invalid Date or overwrite the column with garbage, so it is dropped and
 * the existing value survives.
 */
function hasTargetDate(input: EditablePlanFields): input is EditablePlanFields & {
  targetDate: string;
} {
  return input.targetDate != null && input.targetDate !== '';
}

/**
 * The optional fields for `createPlan`, which takes a real Date.
 *
 * Separate from `planUpdateFields` because the two services disagree on the type --
 * create takes a Date, update takes the raw string and converts it itself.
 */
function createPlanFields(input: EditablePlanFields): {
  description?: string;
  targetDate?: Date;
  schedule?: string;
} {
  return {
    ...(input.description != null ? { description: input.description } : {}),
    ...(hasTargetDate(input) ? { targetDate: new Date(input.targetDate) } : {}),
    ...(input.schedule != null ? { schedule: input.schedule } : {}),
  };
}

/** The optional fields for `updatePlan`, which accepts the raw date string. */
function planUpdateFields(input: EditablePlanFields): {
  description?: string;
  targetDate?: string;
  schedule?: string;
} {
  return {
    ...(input.description != null ? { description: input.description } : {}),
    ...(hasTargetDate(input) ? { targetDate: input.targetDate } : {}),
    ...(input.schedule != null ? { schedule: input.schedule } : {}),
  };
}

export async function interviewPlanRoutes(
  fastify: FastifyInstance,
  opts: {
    interviewPlanService: InterviewPlanService;
    interviewPlanRepo: InterviewPlanRepository;
  }
) {
  const planService = opts.interviewPlanService;
  const adminMutationGuard = createAdminMutationGuard(fastify.csrfProtection);
  const browserPlanMutationGuard: preHandlerAsyncHookHandler = async function (request, reply) {
    if (isAdminApiKey(request)) return;
    if (request.user?.apiKeyId) {
      await reply.code(401).send({ error: 'Admin API key required' });
      return;
    }
    await adminMutationGuard.call(this, request, reply);
  };

  fastify.post('/api/plans', { preHandler: browserPlanMutationGuard }, async (request, reply) => {
    const parsed = createPlanSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid input', details: parsed.error.issues });
    }

    const planId = await planService.createPlan({
      name: parsed.data.name,
      templateId: parsed.data.templateId,
      ...createPlanFields(parsed.data),
    });
    return { id: planId };
  });

  fastify.get('/api/plans', async (request) => {
    const { status, limit, offset } = request.query as {
      status?: PlanStatus;
      limit?: number;
      offset?: number;
    };
    return planService.listPlans({
      ...(status != null ? { status } : {}),
      ...(limit != null ? { limit } : {}),
      ...(offset != null ? { offset } : {}),
    });
  });

  fastify.get('/api/plans/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const plan = await planService.getPlan(id);
    if (!plan) {
      return reply.status(404).send({ error: 'Plan not found' });
    }
    return plan;
  });

  fastify.put(
    '/api/plans/:id',
    { preHandler: browserPlanMutationGuard },
    async (request, _reply) => {
      const { id } = request.params as { id: string };
      const parsed = createPlanSchema.safeParse(request.body);
      if (!parsed.success) {
        return { error: 'Invalid input', details: parsed.error.issues };
      }
      await planService.updatePlan(id, {
        name: parsed.data.name,
        ...planUpdateFields(parsed.data),
      });
      return { id };
    }
  );

  /**
   * Register a `POST /api/plans/:id/<action>` endpoint that simply delegates to
   * one plan-service lifecycle call. These five endpoints differ only in the
   * method and the body they answer with, so collapsing them keeps the route
   * table readable and stops each new lifecycle verb from adding a branch to
   * `interviewPlanRoutes`.
   */
  function registerLifecyclePost(
    path: string,
    run: (id: string) => Promise<unknown>,
    body: Record<string, unknown>
  ): void {
    fastify.post(path, { preHandler: browserPlanMutationGuard }, async (request, _reply) => {
      const { id } = request.params as { id: string };
      await run(id);
      return body;
    });
  }

  registerLifecyclePost('/api/plans/:id/pause', (id) => planService.pausePlan(id), {
    status: 'paused',
  });
  registerLifecyclePost('/api/plans/:id/resume', (id) => planService.resumePlan(id), {
    status: 'running',
  });
  registerLifecyclePost('/api/plans/:id/cancel', (id) => planService.cancelPlan(id), {
    status: 'cancelled',
  });

  fastify.post(
    '/api/plans/:id/send',
    { preHandler: browserPlanMutationGuard },
    async (request, _reply) => {
      const { id } = request.params as { id: string };
      return planService.sendInvitations(id);
    }
  );

  fastify.post(
    '/api/plans/:id/interviews/:interviewId/send',
    { preHandler: browserPlanMutationGuard },
    async (request, _reply) => {
      const { id, interviewId } = request.params as { id: string; interviewId: string };
      return planService.resendToInterview(id, interviewId);
    }
  );

  fastify.post(
    '/api/plans/:id/members',
    { preHandler: browserPlanMutationGuard },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = addMemberSchema.safeParse(request.body);
      if (!parsed.success) {
        const messages = parsed.error.issues.map((issue) => issue.message).join('；');
        return reply.status(400).send({ error: `输入格式错误：${messages}` });
      }
      try {
        return await planService.addMember(id, memberInput(parsed.data));
      } catch (e) {
        const { status, message } = mapServiceErrorToStatus(e);
        return reply.status(status).send({ error: message });
      }
    }
  );

  fastify.delete(
    '/api/plans/:id/members/:interviewId',
    { preHandler: browserPlanMutationGuard },
    async (request, reply) => {
      const { id, interviewId } = request.params as { id: string; interviewId: string };
      try {
        await planService.removeMember(id, interviewId);
        return { status: 'removed' };
      } catch (e) {
        const { status, message } = mapServiceErrorToStatus(e);
        return reply.status(status).send({ error: message });
      }
    }
  );

  fastify.post(
    '/api/plans/:id/remind',
    { preHandler: browserPlanMutationGuard },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const { interviewId } = remindSchema.parse(request.body ?? {});
      try {
        const result = await planService.sendReminder(id, interviewId);
        return result;
      } catch (e) {
        const { status, message } = mapServiceErrorToStatus(e);
        return reply.status(status).send({ error: message });
      }
    }
  );

  registerPlanImportRoutes(fastify, {
    planService,
    interviewPlanRepo: opts.interviewPlanRepo,
    browserPlanMutationGuard,
  });
}
