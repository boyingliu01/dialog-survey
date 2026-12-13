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
      // A zero-length body would satisfy the status check while breaking the
      // page, so the size is asserted too — from the BODY, not `content-length`
      // (walkthrough FC-03): a compression layer or chunked transfer omits or
      // normalises that header, and a healthy asset would fail on transport
      // details rather than on its content.
      expect(String(res?.body ?? '').length).toBeGreaterThan(100);
    });
  }

  it('serves the admin stylesheet with a css content-type', async () => {
    // `prefix: '/'` mounts the plugin at the root, so css is served from the same
    // handler as js — a change in how the prefix is resolved shows up here.
    //
    // Asserted STRICTLY as 200 (walkthrough AR-01): an earlier version accepted
    // `[200, 404]` on the theory that the file might not exist, which makes the
    // test pass when the static plugin stops resolving that route at all — the
    // exact regression it is meant to catch. The file is part of the repo, so a
    // 404 is a failure, not an alternative truth.
    const res = await app?.inject({ method: 'GET', url: '/css/admin.css' });
    expect(res?.statusCode).toBe(200);
    expect(String(res?.headers['content-type'])).toContain('css');
    expect(String(res?.body ?? '').length).toBeGreaterThan(100);
  });

  /**
   * Path traversal is the exact surface the two GHSA fixes address, so the
   * assertion has to be about the response, not about one magic string
   * (walkthrough FC-04).
   *
   * Three independent checks per target, because each alone is easy to satisfy
   * accidentally: the status must be a refusal, the content-type must not be an
   * asset type, and the body must contain none of the signatures that would mean
   * a host file was read. `root:` alone is a `/etc/passwd`-on-glibc signature;
   * `bin:`/`daemon:` catch a different passwd variant, `#include` catches a
   * header file, and a NUL byte catches a binary read.
   */
  const TRAVERSAL_TARGETS = [
    '/js/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
    '/js/%2e%2e%2f%2e%2e%2fetc%2fhostname',
    '/js/%2e%2e%2f%2e%2e%2fproc%2fself%2fenviron',
    '/js/..%2f..%2fetc%2fpasswd',
    '/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
  ] as const;

  const LEAK_SIGNATURES = ['root:', 'bin:', 'daemon:', 'nobody:', '#include', '\u0000'] as const;

  for (const target of TRAVERSAL_TARGETS) {
    it(`refuses traversal ${target} without leaking host file content`, async () => {
      const res = await app?.inject({ method: 'GET', url: target });
      // A successful read of a host file is the failure; anything that refuses it
      // (404 not found, 403 forbidden, 400 bad request) is a pass.
      expect([400, 403, 404]).toContain(res?.statusCode);
      // A 200 with an asset content-type would mean the path normalised INTO the
      // static root and served a real file — a different bypass, also a failure.
      const contentType = String(res?.headers['content-type'] ?? '');
      expect(contentType.includes('javascript')).toBe(false);
      expect(contentType.includes('css')).toBe(false);
      const body = String(res?.body ?? '');
      for (const signature of LEAK_SIGNATURES) {
        expect(body.includes(signature), `leaked "${signature}" via ${target}`).toBe(false);
      }
      // No length heuristic here on purpose (walkthrough AR-02): a framework's
      // verbose error page can legitimately exceed any byte threshold without
      // leaking anything, so that check would fail on formatting rather than on
      // disclosure. The status, content-type and signature checks above are the
      // ones that describe the actual property.
    });
  }
});
