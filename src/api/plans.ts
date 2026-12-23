import type { FastifyInstance, preHandlerAsyncHookHandler } from 'fastify';
import type { DirectoryProvider } from '../integrations/directory.js';
import { createAdminMutationGuard } from '../middleware/admin-csrf.js';
import type { InterviewPlanRepository } from '../repositories/interview-plan.repository.js';
import type { InterviewPlanService } from '../services/interview-plan.service.js';
import { isAdminApiKey } from './plan-guard.js';
import { registerPlanImportRoutes } from './plan-import.js';
import { registerPlanMemberRoutes } from './plan-members.js';
import { registerPlanActionRoutes, registerPlanCrudRoutes } from './plan-routes.js';
import { registerRespondentImportRoutes } from './respondent-import.js';

const administrativePlanPostPattern =
  /^\/api\/plans\/[^/?]+\/(?:send|pause|resume|cancel|remind|members|import-(?:preview|commit)|respondents\/(?:resolve|commit)|interviews\/[^/?]+\/send)(?:\?.*)?$/;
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
 * The browser guard for plan mutations: an admin API key passes, another
 * user-key is rejected, and a browser session goes through the CSRF guard.
 */
function buildBrowserPlanMutationGuard(fastify: FastifyInstance): preHandlerAsyncHookHandler {
  const adminMutationGuard = createAdminMutationGuard(fastify.csrfProtection);
  return async function browserPlanMutationGuard(request, reply) {
    if (isAdminApiKey(request)) return;
    if (request.user?.apiKeyId) {
      await reply.code(401).send({ error: 'Admin API key required' });
      return;
    }
    await adminMutationGuard.call(this, request, reply);
  };
}

export async function interviewPlanRoutes(
  fastify: FastifyInstance,
  opts: {
    interviewPlanService: InterviewPlanService;
    interviewPlanRepo: InterviewPlanRepository;
    directoryProvider?: DirectoryProvider | undefined;
  }
) {
  const planService = opts.interviewPlanService;
  const browserPlanMutationGuard = buildBrowserPlanMutationGuard(fastify);

  await registerPlanCrudRoutes(fastify, { planService, browserPlanMutationGuard });
  await registerPlanActionRoutes(fastify, { planService, browserPlanMutationGuard });
  await registerPlanMemberRoutes(fastify, {
    planService,
    interviewPlanRepo: opts.interviewPlanRepo,
    browserPlanMutationGuard,
  });
  registerPlanImportRoutes(fastify, {
    planService,
    interviewPlanRepo: opts.interviewPlanRepo,
    browserPlanMutationGuard,
  });
  registerRespondentImportRoutes(fastify, {
    planService,
    interviewPlanRepo: opts.interviewPlanRepo,
    browserPlanMutationGuard,
    directoryProvider: opts.directoryProvider,
  });
}
