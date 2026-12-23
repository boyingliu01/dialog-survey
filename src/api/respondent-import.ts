import type { FastifyInstance, preHandlerAsyncHookHandler } from 'fastify';
import { z } from 'zod';
import { createDingTalkDirectoryProvider } from '../integrations/dingtalk/directory-provider.js';
import type { DirectoryProvider } from '../integrations/directory.js';
import type { InterviewPlanRepository } from '../repositories/interview-plan.repository.js';
import {
  type InterviewPlanService,
  InvalidStateError,
  MemberConflictError,
  PlanNotFoundError,
} from '../services/interview-plan.service.js';
import { PreviewTokenError } from '../services/preview-token.js';
import {
  RespondentDirectoryService,
  RespondentInputError,
  RespondentPreviewIncompleteError,
  RespondentPreviewInvalidError,
} from '../services/respondent-directory.service.js';

export interface RespondentImportRouteDeps {
  planService: InterviewPlanService;
  interviewPlanRepo: InterviewPlanRepository;
  browserPlanMutationGuard: preHandlerAsyncHookHandler;
  directoryProvider?: DirectoryProvider | undefined;
}

const commitBodySchema = z
  .object({
    previewToken: z.string().min(1),
    userIds: z.array(z.string().min(1)).min(1).max(2000),
  })
  .strict();

async function rejectUnimportablePlan(
  repo: InterviewPlanRepository,
  planId: string
): Promise<{ errorCode: number; error: string } | null> {
  try {
    const plan = await repo.findById(planId);
    if (!plan) return { errorCode: 404, error: 'Plan not found' };
    if (plan.status !== 'PENDING' && plan.status !== 'READY') {
      return { errorCode: 400, error: '计划当前状态不允许导入成员' };
    }
    return null;
  } catch {
    return { errorCode: 404, error: 'Plan not found' };
  }
}

function importFailure(err: unknown): { status: number; error: string } {
  if (err instanceof PlanNotFoundError) return { status: 404, error: 'Plan not found' };
  if (err instanceof InvalidStateError) return { status: 400, error: err.message };
  if (err instanceof MemberConflictError) return { status: 409, error: err.message };
  return { status: 500, error: err instanceof Error ? err.message : '未知错误' };
}

function previewTokenFailure(err: PreviewTokenError): {
  status: number;
  body: Record<string, unknown>;
} {
  if (err.code === 'not_configured') {
    return { status: 503, body: { error: err.message, code: 'preview_token_not_configured' } };
  }
  return { status: 400, body: { error: err.message } };
}

function resolveFailure(err: unknown): { status: number; body: Record<string, unknown> } {
  if (err instanceof RespondentInputError) return { status: 400, body: { error: err.message } };
  if (err instanceof PreviewTokenError) return previewTokenFailure(err);
  return { status: 502, body: { error: err instanceof Error ? err.message : '解析失败' } };
}

function commitFailure(err: unknown): { status: number; body: Record<string, unknown> } {
  if (err instanceof RespondentPreviewIncompleteError) {
    return {
      status: 409,
      body: { error: err.message, code: 'PREVIEW_INCOMPLETE', blocking: err.blocking },
    };
  }
  if (err instanceof RespondentPreviewInvalidError)
    return { status: 400, body: { error: err.message } };
  if (err instanceof PreviewTokenError) return previewTokenFailure(err);
  const failure = importFailure(err);
  return { status: failure.status, body: { error: failure.error } };
}

/** Agent + UI respondent resolve/commit endpoints. */
export function registerRespondentImportRoutes(
  fastify: FastifyInstance,
  deps: RespondentImportRouteDeps
): void {
  const provider = deps.directoryProvider ?? createDingTalkDirectoryProvider();
  const service = new RespondentDirectoryService(provider);
  const guard = { preHandler: deps.browserPlanMutationGuard };

  fastify.post('/api/plans/:id/respondents/resolve', guard, async (request, reply) => {
    const { id } = request.params as { id: string };
    const planError = await rejectUnimportablePlan(deps.interviewPlanRepo, id);
    if (planError) return reply.code(planError.errorCode).send({ error: planError.error });
    try {
      return await service.resolve(id, request.body);
    } catch (err) {
      const failure = resolveFailure(err);
      return reply.code(failure.status).send(failure.body);
    }
  });

  fastify.post('/api/plans/:id/respondents/commit', guard, async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = commitBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: '请求格式错误：previewToken 与 userIds 必填' });
    }
    try {
      const result = await service.commit(
        id,
        parsed.data.previewToken,
        parsed.data.userIds,
        (planId, rows) =>
          deps.planService.importMembers(
            planId,
            rows.map((row) => ({
              userId: row.userId,
              ...(row.dingtalkName !== undefined ? { dingtalkName: row.dingtalkName } : {}),
            }))
          )
      );
      return {
        imported: result.imported,
        skipped: result.skipped,
        interviewIds: result.interviewIds,
      };
    } catch (err) {
      const failure = commitFailure(err);
      return reply.code(failure.status).send(failure.body);
    }
  });
}
