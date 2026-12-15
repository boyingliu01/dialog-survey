import { describe, expect, it, vi } from 'vitest';

/**
 * @test REQ-BUILDAPP-PARTIAL-INIT-ROLLBACK
 * @intent `buildApp` 把五个局部资源（prisma、stream、cron 任务、审计清理集、消息处理器集）
 *   收进一个 `owned` 对象，并把清理逻辑集中到 `createCleanupFor(owned)`（code-walkthrough
 *   FC-03）。重构声称"行为不变"，但重构最容易破坏的恰恰是**部分初始化失败时的回滚**：
 *   如果第 3 步构造失败，前两步拿到的资源还能被释放吗？
 *
 *   这条测试驱动**真实的 `buildApp`**，让一个后置的注册步骤抛错，然后断言已获取的资源
 *   被真正释放。它检查的是顺序与归属，不是覆盖率——87% 的分支覆盖率证明不了错误路径。
 */

const closed: string[] = [];
const disconnects: string[] = [];

vi.mock('../src/utils/prisma-factory.js', () => ({
  createPrismaClient: () => ({
    $disconnect: async () => {
      disconnects.push('prisma');
    },
    interview: { findMany: async () => [] },
  }),
}));

// Fail at the LAST registration step, i.e. with every resource already owned
// (prisma constructed, cron jobs scheduled). That is the window the rollback
// protects, and `registerApiRoutes` is the last thing `buildApp` awaits.
vi.mock('../src/api/admin-templates.js', () => ({
  adminTemplatesRoutes: Symbol('adminTemplatesRoutes'),
}));

/** A Fastify stand-in that records the onClose hook the app installs. */
function fakeFastify(): unknown {
  const hooks: Array<() => Promise<void> | void> = [];
  const app = {
    addHook: (name: string, fn: () => Promise<void> | void) => {
      if (name === 'onClose') hooks.push(fn);
    },
    decorate: () => {},
    decorateReply: () => {},
    // `buildApp` passes plugins to `register`; a failing registration is how a
    // real Fastify construction aborts, so that is what this stand-in reproduces.
    register: async (plugin: unknown) => {
      if (typeof plugin === 'symbol' && plugin.description === 'adminTemplatesRoutes') {
        throw new Error('boom: admin templates failed to register');
      }
    },
    get: () => {},
    post: () => {},
    addContentTypeParser: () => {},
    setErrorHandler: () => {},
    setNotFoundHandler: () => {},
    // `close()` is what a failing buildApp calls; it must run the hooks in
    // reverse order, as Fastify does.
    close: async () => {
      for (const fn of [...hooks].reverse()) await fn();
      closed.push('fastify');
    },
    ready: async () => {},
    log: { info: () => {}, error: () => {}, warn: () => {} },
  };
  return app;
}

describe('buildApp releases owned resources when construction fails', () => {
  it('disconnects prisma and runs the cleanup hook after a late registration failure', async () => {
    closed.length = 0;
    disconnects.length = 0;

    vi.stubEnv('SESSION_SECRET', 'a'.repeat(32));
    vi.stubEnv('SESSION_SALT', 'bb'.repeat(16));
    vi.stubEnv('ADMIN_API_KEY', 'test-admin-key');
    vi.stubEnv('DINGTALK_CLIENT_ID', 'test-client-id');
    vi.stubEnv('DINGTALK_CLIENT_SECRET', 'test-client-secret');

    const { buildApp } = await import('../src/server.js');

    // The failure must PROPAGATE — a swallowed construction error would leave a
    // half-built app behind, which is worse than no app.
    await expect(
      buildApp({ fastifyFactory: fakeFastify as unknown as () => never })
    ).rejects.toThrow(/admin templates failed to register/);

    // And the resources acquired BEFORE the failure must be released.
    expect(closed, 'the app must be closed on a construction failure').toContain('fastify');
    expect(disconnects, 'the prisma client must be disconnected').toContain('prisma');

    vi.unstubAllEnvs();
  }, 30_000);
});
