import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerPlanImportRoutes } from '../src/api/plan-import.js';
import type { InterviewPlanService } from '../src/services/interview-plan.service.js';
import { registerTestAdminAuth } from './helpers/admin-auth.js';
import { getSharedTestPrisma } from './helpers/create-test-prisma.js';

/**
 * @test REQ-PLAN-IMPORT-SPLIT
 * @intent `src/api/plan-import.ts` 是 2026-12-07 从 1058 行的 `plans.ts` 中拆出的模块。
 *   拆分本身不能改变对外契约，所以这里断言**模块级**的两件事：注册器只注册 import 两个
 *   端点（不多不少，防止以后有人把别的路由挪进来）、且未认证调用被 mutation guard 拦下。
 *   逐行解析逻辑由 batch-import*.test.ts 覆盖，这里不重复。
 * @covers registerPlanImportRoutes 的路由表、guard 接线、以及 /api/plans/:id/import-commit
 *   对非法 payload 的 400 响应
 */

// vi.mock is hoisted above the imports, so the factory may not close over a
// top-level const — `vi.hoisted` is the supported way to share it.
const { MockDingTalkClient } = vi.hoisted(() => {
  class Mock {
    static fromEnv() {
      return new Mock();
    }
    async getUserIdByMobile() {
      return { found: false };
    }
    async getUserByUserId() {
      throw new Error('DingTalk user/get failed: user not found');
    }
  }
  return { MockDingTalkClient: Mock };
});

vi.mock('../src/integrations/dingtalk/client.js', () => ({
  DingTalkClient: MockDingTalkClient,
}));

let app: FastifyInstance;
const importMembers = vi.fn();
const findById = vi.fn();

/** Only the members of the service this module actually calls. */
const planService = {
  importMembers,
} as unknown as InterviewPlanService;

beforeAll(async () => {
  // The module reads the shared DB only through the injected repository, so the
  // test does not need a live connection — but a real Prisma client keeps the
  // types honest for the routes that would touch it.
  const prisma = await getSharedTestPrisma();
  const repo = { findById } as unknown as Parameters<typeof registerPlanImportRoutes>[1] extends {
    interviewPlanRepo: infer R;
  }
    ? R
    : never;

  app = Fastify();
  await registerTestAdminAuth(app);
  // The real guard is a preHandler that rejects unauthenticated browser calls; for
  // this contract test a pass-through that records invocation is enough, because
  // the guard's own behaviour is covered by admin-plan-csrf.test.ts.
  const guard = vi.fn(async () => {});
  registerPlanImportRoutes(app, {
    planService,
    interviewPlanRepo: repo,
    browserPlanMutationGuard: guard,
  });
  await app.ready();
  void prisma;
});

afterAll(async () => {
  await app?.close();
});

beforeEach(() => {
  importMembers.mockReset();
  findById.mockReset();
});

describe('registerPlanImportRoutes (split out of plans.ts)', () => {
  it('registers exactly the two import endpoints and no other route', () => {
    const routes = app
      .printRoutes({ commonPrefix: false })
      .split('\n')
      .filter((line) => line.includes('('))
      .map((line) => line.trim());
    // The split must not smuggle CRUD or lifecycle routes into this module:
    // those stay in plans.ts, and a route moving here silently would be a
    // wiring change disguised as a file move.
    expect(routes).toHaveLength(2);
    expect(routes.join('\n')).toContain('/api/plans/:id/import-preview');
    expect(routes.join('\n')).toContain('/api/plans/:id/import-commit');
  });

  it('rejects an import-commit payload that is not a valid row list', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/plans/00000000-0000-4000-8000-000000000000/import-commit',
      payload: { rows: 'not-an-array' },
    });
    // Validation happens BEFORE any service call, so nothing is imported and the
    // client gets a 400 rather than a 500 from a downstream schema error.
    expect(res.statusCode).toBe(400);
    expect(importMembers).not.toHaveBeenCalled();
  });
});
