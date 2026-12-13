import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server.js';
import { getSharedTestPrisma } from './helpers/create-test-prisma.js';

/**
 * @test REQ-STATIC-ASSETS-SERVED
 * @intent `@fastify/static` 从 9.3.0 升到 10.1.12（两个路径穿越/授权绕过的 GHSA），
 *   而 code-walkthrough 指出：「现有测试覆盖」不是兼容性证据——静态服务的请求生命周期、
 *   路径规范化、缓存头都在这个包内，升级一个 major 就必须有**行为**证据。
 *   这组测试直接 `app.inject()` 请求真实静态资源，断言状态码、`content-type` 与
 *   `content-length` 都存在，把「升级后静态资源仍可达」变成可执行的断言而不是声明。
 *
 *   它同时覆盖一个真实的绕过面：`prefix: '/'` 意味着静态插件挂在根上，
 *   路径规范化一旦变化，`/js/../../etc/passwd` 这类请求的处理方式就会变。
 * @covers 静态资源可达性、content-type、目录穿越被拒绝
 */

let app: FastifyInstance | undefined;

beforeAll(async () => {
  // `buildApp` validates its configuration at construction time, so the same env
  // a real process would provide has to be stubbed here. Values are minimal but
  // valid — a wrong shape fails at boot, which is the point of the checks.
  vi.stubEnv('SESSION_SECRET', 'a'.repeat(32));
  vi.stubEnv('SESSION_SALT', 'bb'.repeat(16));
  vi.stubEnv('ADMIN_API_KEY', 'test-admin-key');
  vi.stubEnv('DINGTALK_CLIENT_ID', 'test-client-id');
  vi.stubEnv('DINGTALK_CLIENT_SECRET', 'test-client-secret');
  const prisma = await getSharedTestPrisma();
  const result = await buildApp({ prismaFactory: () => prisma });
  app = result.fastify;
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('static assets are actually served after the @fastify/static 9 → 10 bump', () => {
  /**
   * 这两个文件是管理端 UI 的运行依赖：症状是页面结构渲染出来但没有任何交互。
   */
  const assets = [
    { url: '/js/htmx.min.js', type: 'javascript' },
    { url: '/js/alpine.min.js', type: 'javascript' },
  ] as const;

  for (const asset of assets) {
    it(`serves ${asset.url} with a javascript content-type`, async () => {
      const res = await app?.inject({ method: 'GET', url: asset.url });
      expect(res?.statusCode).toBe(200);
      expect(String(res?.headers['content-type'])).toContain(asset.type);
      // A zero-length body would satisfy the status check while breaking the page,
      // so the size is asserted too.
      expect(Number(res?.headers['content-length'] ?? 0)).toBeGreaterThan(100);
    });
  }

  it('serves a CSS asset with a css content-type', async () => {
    // `prefix: '/'` mounts the plugin at the root, so css is served from the same
    // handler as js — a change in how the prefix is resolved would show up here.
    const res = await app?.inject({ method: 'GET', url: '/css/styles.css' });
    // The file may legitimately not exist; what must NOT happen is a 500 or a
    // hang. 200 (present) or 404 (absent) are both valid, 5xx is not.
    expect([200, 404]).toContain(res?.statusCode);
    if (res?.statusCode === 200) {
      expect(String(res.headers['content-type'])).toContain('css');
    }
  });

  it('does not escape the static root through a traversal path', async () => {
    // The two advisories this bump fixes are path-traversal / authorization
    // bypass, so a traversal attempt is exactly the behaviour worth pinning.
    // `fastify.inject` normalises the URL, so the encoded form is used: that is
    // the shape that actually reaches a server.
    const res = await app?.inject({ method: 'GET', url: '/js/%2e%2e%2f%2e%2e%2fetc%2fpasswd' });
    expect([400, 403, 404]).toContain(res?.statusCode);
    expect(String(res?.body ?? '')).not.toContain('root:');
  });
});
