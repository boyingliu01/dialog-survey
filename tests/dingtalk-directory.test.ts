import csrfProtection from '@fastify/csrf-protection';
import secureSession from '@fastify/secure-session';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerDingTalkDirectoryRoutes } from '../src/api/dingtalk-directory.js';
import { DirectoryError, type DirectoryProvider } from '../src/integrations/directory.js';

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

let app: FastifyInstance;

async function buildApp(provider: DirectoryProvider = fakeProvider()): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  await instance.register(secureSession, { secret: 'a'.repeat(32), salt: 'b'.repeat(16) });
  await instance.register(csrfProtection);
  registerDingTalkDirectoryRoutes(instance, { provider });
  await instance.ready();
  return instance;
}

beforeEach(() => {
  vi.stubEnv('ADMIN_API_KEY', 'admin-key');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  if (app) await app.close();
});

describe('DingTalk directory proxy routes', () => {
  it('serves departments, users, groups and search with admin auth', async () => {
    app = await buildApp();
    const headers = { 'x-admin-key': 'admin-key' };
    const depts = await app.inject({
      method: 'GET',
      url: '/api/dingtalk/departments?parentId=1',
      headers,
    });
    expect(depts.statusCode).toBe(200);
    expect(depts.json()).toEqual({ departments: [{ id: 2, name: '研发部', parentId: 1 }] });

    const users = await app.inject({
      method: 'GET',
      url: '/api/dingtalk/departments/2/users',
      headers,
    });
    expect(users.json()).toMatchObject({ users: [{ userId: 'u1' }], truncated: false });

    const search = await app.inject({
      method: 'GET',
      url: '/api/dingtalk/users/search?q=%E5%BC%A0%E4%B8%89',
      headers,
    });
    expect(search.statusCode).toBe(200);

    const groups = await app.inject({ method: 'GET', url: '/api/dingtalk/groups', headers });
    expect(groups.json()).toEqual({ groups: [{ id: 'c1', name: '访谈群' }], truncated: false });

    const members = await app.inject({
      method: 'GET',
      url: '/api/dingtalk/groups/c1/members',
      headers,
    });
    expect(members.json()).toMatchObject({ users: [{ userId: 'u1' }], truncated: false });
  });

  it('maps directory errors to structured HTTP statuses', async () => {
    app = await buildApp(
      fakeProvider({
        listGroups: vi.fn().mockRejectedValue(new DirectoryError('permission_denied', '缺少权限')),
      })
    );
    const denied = await app.inject({
      method: 'GET',
      url: '/api/dingtalk/groups',
      headers: { 'x-admin-key': 'admin-key' },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toEqual({ error: '缺少权限', code: 'permission_denied' });

    app = await buildApp(
      fakeProvider({
        listGroups: vi.fn().mockRejectedValue(new DirectoryError('not_configured', '未配置')),
      })
    );
    const unconfigured = await app.inject({
      method: 'GET',
      url: '/api/dingtalk/groups',
      headers: { 'x-admin-key': 'admin-key' },
    });
    expect(unconfigured.statusCode).toBe(503);
  });

  it('requires admin credentials for directory reads', async () => {
    app = await buildApp();
    const anonymous = await app.inject({ method: 'GET', url: '/api/dingtalk/groups' });
    expect(anonymous.statusCode).toBe(302);
    const onlyApiKey = await app.inject({
      method: 'GET',
      url: '/api/dingtalk/groups',
      headers: { 'x-api-key': 'admin-key' }, // pragma: allowlist secret
    });
    expect(onlyApiKey.statusCode).toBe(302);
  });
});
