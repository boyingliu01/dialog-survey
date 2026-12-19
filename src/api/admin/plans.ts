// @no-test-required: covered by tests/admin-plan-matcher.test.ts and tests/e2e/admin-*.e2e.test.ts
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { adminAuth } from '../../middleware/admin-auth.js';
import { error, info } from '../../utils/logger.js';
import { htmlError } from './html.js';
import { type AdminRoutesDeps, createAdminGuard } from './shared.js';
import { buildInviteeNameMap, parseTemplateContent } from './view-models.js';

const API_PATH = '/admin/api';

/**
 * Plan management pages under `/admin/content/plans*`.
 *
 * These render the plan form and the two plan-detail variants (with and without
 * the analytics summary), plus the delete endpoint the tree view calls. The
 * template select is loaded here too because a plan form cannot render without
 * one — that dependency is what ties these routes together.
 */
/** A ready-to-send reply: status code plus HTML body. */
interface AdminReply {
  status: number;
  body: string;
}

/**
 * What deleting a plan from the admin UI should answer.
 *
 * Returns the reply rather than sending it, so the handler keeps one call to
 * `reply.status(...).send(...)` and the four outcomes (missing, forced, blocked,
 * plain) stay readable as a list. `force` is checked BEFORE the blocker on purpose:
 * `?force=true` is the operator having already accepted the cascade in the dialog.
 */
async function deletePlanOutcome(
  service: {
    findByIdWithDeleteChecks(id: string): Promise<{ _count: PlanDeleteCounts } | null>;
    deletePlan(id: string): Promise<unknown>;
    deletePlanWithInterviews(id: string): Promise<{
      planName: string;
      interviewCount: number;
      batchReportCount: number;
    }>;
  },
  id: string,
  force: boolean
): Promise<AdminReply> {
  const plan = await service.findByIdWithDeleteChecks(id);
  if (!plan) return { status: 404, body: '计划不存在' };

  if (force) return { status: 200, body: await forceDeleteMessage(service, id) };

  const blocker = deleteBlocker(plan._count);
  if (blocker) return { status: 409, body: blocker };

  await service.deletePlan(id);
  info('Admin plan deleted', { planId: id });
  return { status: 200, body: '<div class="text-green-600">计划已删除</div>' };
}

/** The row counts that decide whether a delete cascades. */
interface PlanDeleteCounts {
  interviews: number;
  batchReports: number;
}

/**
 * Delete the plan together with everything hanging off it, and say what went.
 *
 * The counts come from the delete call's own result rather than a preceding read:
 * reporting "3 interviews deleted" from a read that raced another turn could
 * describe more than was actually removed.
 */
async function forceDeleteMessage(
  service: {
    deletePlanWithInterviews(id: string): Promise<{
      planName: string;
      interviewCount: number;
      batchReportCount: number;
    }>;
  },
  id: string
): Promise<string> {
  const result = await service.deletePlanWithInterviews(id);
  return `<div class="text-green-600">计划「${result.planName}」已删除，同时删除 ${result.interviewCount} 条访谈记录和 ${result.batchReportCount} 个批量报告</div>`;
}

/**
 * The 409 warning page for a plan that still has data attached, or null.
 *
 * The counts are exposed as data attributes so the confirm dialog can quote them
 * without a second request. Reporting them as a plain sentence would leave the
 * front end parsing prose to build its message.
 */
function deleteBlocker(counts: PlanDeleteCounts): string | null {
  const parts: string[] = [];
  if (counts.interviews > 0) parts.push(`${counts.interviews} 个访谈记录`);
  if (counts.batchReports > 0) parts.push(`${counts.batchReports} 个批量报告`);
  if (parts.length === 0) return null;

  return `<div class="text-red-600" data-delete-warning="true" data-count-interviews="${counts.interviews}" data-count-reports="${counts.batchReports}">该计划关联了 ${parts.join('、')}，删除将一并删除这些数据</div>`;
}

export async function registerPlanPageRoutes(
  fastify: FastifyInstance,
  opts: AdminRoutesDeps
): Promise<void> {
  registerPlanForms(fastify, opts);
  registerPlanDetails(fastify, opts);
  registerPlanDeletion(fastify, opts.interviewPlanService);
}

function registerPlanForms(fastify: FastifyInstance, opts: AdminRoutesDeps): void {
  registerNewPlanForm(fastify, opts.templateRepo);
  registerEditPlanForm(fastify, opts.templateRepo, opts.interviewPlanService);
  registerTemplateInfo(fastify, opts.templateRepo);
}

function registerNewPlanForm(
  fastify: FastifyInstance,
  templateRepo: AdminRoutesDeps['templateRepo']
): void {
  // GET /admin/content/plans/new — HTMX fragment for new plan form
  fastify.get(
    '/admin/content/plans/new',
    { preHandler: adminAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { templateId } = (request.query as Record<string, string | undefined>) || {};
      const templates = await templateRepo.usage.findAllForSelect();
      return reply.view('admin/content/plan-form.njk', {
        templates,
        selectedTemplateId: templateId || null,
      });
    }
  );
}

function registerEditPlanForm(
  fastify: FastifyInstance,
  templateRepo: AdminRoutesDeps['templateRepo'],
  interviewPlanService: AdminRoutesDeps['interviewPlanService']
): void {
  // GET /admin/content/plans/:id/edit — HTMX fragment for edit plan form
  fastify.get(
    '/admin/content/plans/:id/edit',
    { preHandler: adminAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const plan = await interviewPlanService.findByIdWithTemplate(id);
      if (!plan) return reply.status(404).type('text/html').send('计划不存在');
      const templates = await templateRepo.usage.findAllForSelect();
      return reply.view('admin/content/plan-form.njk', {
        templates,
        plan,
        selectedTemplateId: plan.templateId,
        isEdit: true,
      });
    }
  );
}

function registerTemplateInfo(
  fastify: FastifyInstance,
  templateRepo: AdminRoutesDeps['templateRepo']
): void {
  // GET /admin/content/templates/:id — the template's detail (info) page.
  // It lives with the plan pages because the tree opens it from a plan row and
  // it renders the same counts the plan detail shows.
  fastify.get(
    '/admin/content/templates/:id',
    { preHandler: adminAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const template = await templateRepo.usage.findByIdWithCounts(id);
      if (!template) return reply.status(404).type('text/html').send('模板不存在');
      const { content: parsedContent, questions } = parseTemplateContent(template.content);
      const tpl = {
        ...template,
        _planCount: template._count.interviewPlans,
        _interviewCount: template._count.interviews,
      };
      return reply.view('admin/content/template-info.njk', {
        template: tpl,
        questions,
        invitationPrompt: parsedContent['invitationPrompt'] as string | undefined,
        closingMessage: parsedContent['closingMessage'] as string | undefined,
      });
    }
  );
}

function registerPlanDetails(fastify: FastifyInstance, opts: AdminRoutesDeps): void {
  registerPlanDetail(fastify, opts.interviewPlanService, opts.analyticsService);
  registerAllPlanInterviews(fastify, opts.interviewPlanService, opts.interviewRepo);
}

function registerPlanDetail(
  fastify: FastifyInstance,
  interviewPlanService: AdminRoutesDeps['interviewPlanService'],
  analyticsService: AdminRoutesDeps['analyticsService']
): void {
  // GET /admin/content/plans/:id
  fastify.get(
    '/admin/content/plans/:id',
    { preHandler: adminAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const plan = await interviewPlanService.findByIdWithInterviewsAndCounts(id);
      if (!plan) return reply.status(404).type('text/html').send('计划不存在');
      const completed = plan.interviews.filter((i) => i.status === 'COMPLETED');
      let planStats = null;
      try {
        planStats = await analyticsService.getPlanStats(id);
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : 'Failed to compute plan stats';
        error('Failed to load plan stats for plan-detail render', { planId: id, error: errMsg });
      }
      const inviteeMap = buildInviteeNameMap(plan.inviteeData);
      return reply.view('admin/content/plan-detail.njk', {
        plan,
        template: plan.template,
        interviews: plan.interviews,
        totalInterviews: plan._count.interviews,
        completedCount: completed.length,
        completionRate:
          plan.sentCount > 0 ? Math.round((completed.length / plan.sentCount) * 100) : 0,
        planStats,
        inviteeMap,
      });
    }
  );
}

function registerAllPlanInterviews(
  fastify: FastifyInstance,
  interviewPlanService: AdminRoutesDeps['interviewPlanService'],
  interviewRepo: AdminRoutesDeps['interviewRepo']
): void {
  // GET /admin/content/plans/:id/all-interviews
  fastify.get(
    '/admin/content/plans/:id/all-interviews',
    { preHandler: adminAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const interviews = await interviewRepo.findByPlanId(id);
      const plan = await interviewPlanService.findByIdWithTemplate(id);
      if (!plan) return reply.status(404).type('text/html').send('计划不存在');
      const completed = interviews.filter((i) => i.status === 'COMPLETED');
      return reply.view('admin/content/plan-detail.njk', {
        plan: { ...plan, sentCount: 0 },
        template: plan.template,
        interviews,
        totalInterviews: interviews.length,
        completedCount: completed.length,
        completionRate: 0,
      });
    }
  );
}

function registerPlanDeletion(
  fastify: FastifyInstance,
  interviewPlanService: AdminRoutesDeps['interviewPlanService']
): void {
  const adminMutationGuard = createAdminGuard(fastify);
  // DELETE /admin/api/plans/:id — with `?force=true` the interviews go too
  fastify.delete(
    `${API_PATH}/plans/:id`,
    { preHandler: adminMutationGuard },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const query = request.query as { force?: string };
      try {
        const outcome = await deletePlanOutcome(interviewPlanService, id, query.force === 'true');
        return reply
          .status(outcome.status)
          .type(outcome.status === 404 ? 'text/html' : 'text/html; charset=utf-8')
          .send(outcome.body);
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : 'Failed to delete plan';
        error('Failed to delete admin plan', { error: errMsg, planId: id });
        return reply.status(500).send(htmlError(errMsg));
      }
    }
  );
}
