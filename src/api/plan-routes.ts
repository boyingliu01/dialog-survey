// @no-test-required: covered by tests/plans-api.test.ts, tests/interview-plan-members-phone.test.ts and tests/admin-plan-route-csrf.test.ts
import type { FastifyInstance, preHandlerAsyncHookHandler } from 'fastify';
import type { InterviewPlanService } from '../services/interview-plan.service.js';
import type { PlanStatus } from '../utils/prisma-client.js';
import { createPlanFields, planUpdateFields } from './plan-fields.js';
import { createPlanSchema } from './plan-schemas.js';

/** The optional list filters, with absent keys left absent rather than undefined. */
function planListQuery(query: unknown): {
  status?: PlanStatus;
  limit?: number;
  offset?: number;
} {
  const { status, limit, offset } = query as {
    status?: PlanStatus;
    limit?: number;
    offset?: number;
  };
  return {
    ...(status != null ? { status } : {}),
    ...(limit != null ? { limit } : {}),
    ...(offset != null ? { offset } : {}),
  };
}

export interface PlanCrudRoutesOptions {
  planService: InterviewPlanService;
  browserPlanMutationGuard: preHandlerAsyncHookHandler;
}

/**
 * The CRUD endpoints of the plan API (`POST /api/plans`, `GET /api/plans`,
 * `GET /api/plans/:id`, `PUT /api/plans/:id`).
 *
 * Extracted from `interviewPlanRoutes` so the registration function reads as a
 * route table; the bodies are unchanged.
 */
export async function registerPlanCrudRoutes(
  fastify: FastifyInstance,
  opts: PlanCrudRoutesOptions
): Promise<void> {
  const { planService, browserPlanMutationGuard } = opts;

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
    return planService.listPlans(planListQuery(request.query));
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
}

export interface PlanActionRoutesOptions {
  planService: InterviewPlanService;
  browserPlanMutationGuard: preHandlerAsyncHookHandler;
}

/**
 * The lifecycle action endpoints (`pause`, `resume`, `cancel`, `send` and the
 * per-interview resend).
 *
 * The three state transitions share one registration helper; they differ only
 * in the method and the body they answer with.
 */
export async function registerPlanActionRoutes(
  fastify: FastifyInstance,
  opts: PlanActionRoutesOptions
): Promise<void> {
  const { planService, browserPlanMutationGuard } = opts;

  const registerLifecyclePost = (
    path: string,
    run: (id: string) => Promise<unknown>,
    body: Record<string, unknown>
  ): void => {
    fastify.post(path, { preHandler: browserPlanMutationGuard }, async (request, _reply) => {
      const { id } = request.params as { id: string };
      await run(id);
      return body;
    });
  };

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
}
