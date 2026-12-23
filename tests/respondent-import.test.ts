import csrfProtection from '@fastify/csrf-protection';
import secureSession from '@fastify/secure-session';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerRespondentImportRoutes } from '../src/api/respondent-import.js';
import type { DirectoryProvider } from '../src/integrations/directory.js';
import { createAdminMutationGuard } from '../src/middleware/admin-csrf.js';
import type { InterviewPlanRepository } from '../src/repositories/interview-plan.repository.js';
import type { InterviewPlanService } from '../src/services/interview-plan.service.js';

const SECRET = 'p'.repeat(32);

function fakeProvider(overrides: Partial<DirectoryProvider> = {}): DirectoryProvider {
  return {
    searchUsers: vi.fn().mockResolvedValue([{ userId: 'u1', name: '张三', source: 'search' }]),
    getUser: vi.fn().mockResolvedValue({ userId: 'u1', name: '张三', source: 'user' }),
    lookupByPhone: vi.fn().mockResolvedValue(null),
    listDepartments: vi.fn().mockResolvedValue([{ id: 2, name: '研发部', parentId: 1 }]),
    listDepartmentUsers: vi.fn().mockResolvedValue({
      items: [{ userId: 'u1', name: '张三', source: 'department' }],
      truncated: false,
    }),
    listGroups: vi
      .fn()
      .mockResolvedValue({ items: [{ id: 'c1', name: '访谈群' }], truncated: false }),
    listGroupMembers: vi.fn().mockResolvedValue({
      items: [{ userId: 'u1', name: '张三', source: 'group' }],
      truncated: false,
    }),
    ...overrides,
  };
}

function cookieHeader(setCookie: string | string[] | undefined): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  return list.map((c) => c.split(';')[0]).join('; ');
}

let app: FastifyInstance;
const importMembers = vi.fn();
const findById = vi.fn();

async function buildApp(provider: DirectoryProvider = fakeProvider()): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  await instance.register(secureSession, { secret: 'a'.repeat(32), salt: 'b'.repeat(16) });
  await instance.register(csrfProtection);
  instance.post('/test/session', async (request) => {
    request.session.set('admin', {
      userId: 'session-admin',
      role: 'admin',
      loginTime: Date.now(),
      lastActivity: Date.now(),
    });
    return { authenticated: true };
  });
  instance.get('/test/csrf', async (_request, reply) => ({ token: reply.generateCsrf() }));
  const planService = { importMembers } as unknown as InterviewPlanService;
  const repo = { findById } as unknown as InterviewPlanRepository;
  registerRespondentImportRoutes(instance, {
    planService,
    interviewPlanRepo: repo,
    browserPlanMutationGuard: createAdminMutationGuard(instance.csrfProtection),
    directoryProvider: provider,
  });
  await instance.ready();
  return instance;
}

async function sessionState(target: FastifyInstance): Promise<{ cookie: string; token: string }> {
  const session = await target.inject({ method: 'POST', url: '/test/session' });
  const cookie = cookieHeader(session.headers['set-cookie']);
  const csrf = await target.inject({ method: 'GET', url: '/test/csrf', headers: { cookie } });
  const token = (csrf.json() as { token: string }).token;
  const cookie2 = cookieHeader(csrf.headers['set-cookie']);
  return { cookie: cookie2 ? `${cookie}; ${cookie2}` : cookie, token };
}

beforeEach(() => {
  vi.stubEnv('ADMIN_API_KEY', 'admin-key');
  vi.stubEnv('PREVIEW_TOKEN_SECRET', SECRET);
  importMembers.mockReset();
  findById.mockReset();
  findById.mockResolvedValue({ id: 'plan-1', status: 'PENDING' });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  if (app) await app.close();
});

describe('respondent import API', () => {
  it('resolves and commits through the admin key', async () => {
    app = await buildApp();
    importMembers.mockResolvedValue({ imported: 1, skipped: 0, interviewIds: ['i1'] });
    const resolve = await app.inject({
      method: 'POST',
      url: '/api/plans/plan-1/respondents/resolve',
      headers: { 'x-admin-key': 'admin-key' },
      payload: { userIds: ['u1'] },
    });
    expect(resolve.statusCode).toBe(200);
    const body = resolve.json() as { previewToken: string; ok: number };
    expect(body.ok).toBe(1);
    expect(body.previewToken).toBeTruthy();

    const commit = await app.inject({
      method: 'POST',
      url: '/api/plans/plan-1/respondents/commit',
      headers: { 'x-admin-key': 'admin-key' },
      payload: { previewToken: body.previewToken, userIds: ['u1'] },
    });
    expect(commit.statusCode).toBe(200);
    expect(commit.json()).toEqual({ imported: 1, skipped: 0, interviewIds: ['i1'] });
    expect(importMembers).toHaveBeenCalledWith('plan-1', [{ userId: 'u1', dingtalkName: '张三' }]);
  });

  it('rejects missing plan, invalid state, empty input and bad commit body', async () => {
    app = await buildApp();
    findById.mockResolvedValueOnce(null);
    const missing = await app.inject({
      method: 'POST',
      url: '/api/plans/nope/respondents/resolve',
      headers: { 'x-admin-key': 'admin-key' },
      payload: { userIds: ['u1'] },
    });
    expect(missing.statusCode).toBe(404);

    findById.mockResolvedValueOnce({ id: 'plan-1', status: 'COMPLETED' });
    const badState = await app.inject({
      method: 'POST',
      url: '/api/plans/plan-1/respondents/resolve',
      headers: { 'x-admin-key': 'admin-key' },
      payload: { userIds: ['u1'] },
    });
    expect(badState.statusCode).toBe(400);

    const empty = await app.inject({
      method: 'POST',
      url: '/api/plans/plan-1/respondents/resolve',
      headers: { 'x-admin-key': 'admin-key' },
      payload: {},
    });
    expect(empty.statusCode).toBe(400);

    const badCommit = await app.inject({
      method: 'POST',
      url: '/api/plans/plan-1/respondents/commit',
      headers: { 'x-admin-key': 'admin-key' },
      payload: { previewToken: 'x' },
    });
    expect(badCommit.statusCode).toBe(400);
  });

  it('enforces session CSRF and admin key auth', async () => {
    app = await buildApp();
    const state = await sessionState(app);
    const noCsrf = await app.inject({
      method: 'POST',
      url: '/api/plans/plan-1/respondents/resolve',
      headers: { cookie: state.cookie },
      payload: { userIds: ['u1'] },
    });
    expect(noCsrf.statusCode).toBe(403);
    const withCsrf = await app.inject({
      method: 'POST',
      url: '/api/plans/plan-1/respondents/resolve',
      headers: { cookie: state.cookie, 'x-csrf-token': state.token },
      payload: { userIds: ['u1'] },
    });
    expect(withCsrf.statusCode).toBe(200);

    const anonymous = await app.inject({
      method: 'POST',
      url: '/api/plans/plan-1/respondents/resolve',
      payload: { userIds: ['u1'] },
    });
    expect(anonymous.statusCode).toBe(401);
  });
});
