import type { FastifyInstance, FastifyReply } from 'fastify';
import { createDingTalkDirectoryProvider } from '../integrations/dingtalk/directory-provider.js';
import {
  DirectoryError,
  type DirectoryProvider,
  classifyDirectoryError,
} from '../integrations/directory.js';
import { adminAuth } from '../middleware/admin-auth.js';
import { error as logError } from '../utils/logger.js';

const ERROR_STATUS: Record<string, number> = {
  not_configured: 503,
  permission_denied: 403,
  not_found: 404,
  too_many_results: 422,
  upstream_error: 502,
};

export interface DingTalkDirectoryRouteDeps {
  provider?: DirectoryProvider;
}

function directoryErrorReply(reply: FastifyReply, err: unknown, operation: string): FastifyReply {
  const mapped = err instanceof DirectoryError ? err : classifyDirectoryError(err);
  logError('DingTalk directory request failed', {
    operation,
    code: mapped.code,
    reason: err instanceof Error ? err.message : String(err),
  });
  return reply
    .code(ERROR_STATUS[mapped.code] ?? 502)
    .send({ error: mapped.message, code: mapped.code });
}

function parsePositiveInt(raw: unknown, fallback?: number): number | null {
  if (raw === undefined && fallback !== undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) return null;
  return value;
}

/** Read-only DingTalk directory proxy used by the admin UI. */
export function registerDingTalkDirectoryRoutes(
  fastify: FastifyInstance,
  deps: DingTalkDirectoryRouteDeps = {}
): void {
  const provider = deps.provider ?? createDingTalkDirectoryProvider();
  const guard = { preHandler: adminAuth };

  fastify.get('/api/dingtalk/departments', guard, async (request, reply) => {
    const query = request.query as { parentId?: string };
    const parentId = parsePositiveInt(query.parentId, 1);
    if (parentId === null) return reply.code(400).send({ error: 'parentId 必须为正整数' });
    try {
      return { departments: await provider.listDepartments(parentId) };
    } catch (err) {
      return directoryErrorReply(reply, err, 'departments');
    }
  });

  fastify.get('/api/dingtalk/departments/:id/users', guard, async (request, reply) => {
    const { id } = request.params as { id: string };
    const deptId = parsePositiveInt(id);
    if (deptId === null) return reply.code(400).send({ error: '部门 ID 必须为正整数' });
    try {
      const result = await provider.listDepartmentUsers(deptId);
      return { users: result.items, truncated: result.truncated };
    } catch (err) {
      return directoryErrorReply(reply, err, 'departmentUsers');
    }
  });

  fastify.get('/api/dingtalk/users/search', guard, async (request, reply) => {
    const query = request.query as { q?: string };
    const q = (query.q ?? '').trim();
    if (!q) return reply.code(400).send({ error: '请输入搜索关键词' });
    try {
      return { users: await provider.searchUsers(q) };
    } catch (err) {
      return directoryErrorReply(reply, err, 'searchUsers');
    }
  });

  fastify.get('/api/dingtalk/groups', guard, async (_request, reply) => {
    try {
      const result = await provider.listGroups();
      return { groups: result.items, truncated: result.truncated };
    } catch (err) {
      return directoryErrorReply(reply, err, 'groups');
    }
  });

  fastify.get('/api/dingtalk/groups/:id/members', guard, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!id.trim()) return reply.code(400).send({ error: '群 ID 不能为空' });
    try {
      const result = await provider.listGroupMembers(id);
      return { users: result.items, truncated: result.truncated };
    } catch (err) {
      return directoryErrorReply(reply, err, 'groupMembers');
    }
  });
}
