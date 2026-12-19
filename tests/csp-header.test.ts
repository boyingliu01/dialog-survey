import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { addSecurityHeadersHook, buildContentSecurityPolicy } from '../src/server-build-helpers.js';

/**
 * @test REQ-CSP-HEADER-CONTRACT
 * @intent issue #125：`unsafe-eval` 被 `4a3f239`（一个 CSV 导入特性提交）静默回退，
 *   五个月无人发现，因为没有任何测试断言 CSP 值——`tests/helpers/test-server.ts`
 *   **复制**了同一个字符串，副本永远不可能与生产分歧。
 *
 *   本文件断言**生产构建器**，并把它固定为逐字快照，使任何指令的顺序变化、丢失或
 *   新增都必须是一次有意的修改。
 *
 *   一次 nonce 尝试的记录（2026-12-14）：per-request nonce 曾实现并被回退。
 *   在 CSP Level 3 下 nonce 会让 `'unsafe-inline'` 对 script 失效，因此每个内联
 *   `<script>` 都必须带它；而 `{{ cspNonce }}` 在**所有**模板里求值为空——真实
 *   Playwright 对 `/admin` 实测 `nonces: ["", ""]`、`typeof window.reanalyzeInterview
 *   === 'undefined'`，管理端的「重新分析」按钮点了没反应，而响应头仍然宣告了一个
 *   nonce（这正是"只断言 header"会一直通过的原因）。传输失败点在 `reply.locals`：
 *   `@fastify/view` 装饰它并从自己的 `onRequest` 重置为 `{}`，我们 `preHandler`
 *   写入的值到不了渲染上下文。与其发布一个静默禁用自身 JavaScript 的头，nonce 被
 *   移除。重新引入需要一条真正可用的传输路径（逐调用点显式传参，或在 view 重置
 *   `locals` 之后再合并），两条都可行，但都**未验证**，所以都不声称。
 */

/**
 * Mount the PRODUCTION header hook with a deterministic nonce factory.
 *
 * The locals decorator mimics `@fastify/view`: it owns `reply.locals` and resets
 * it in its own onRequest hook. The nonce hook is registered AFTER that, as in
 * the real server, so it must survive the reset.
 */
async function createApp(): Promise<FastifyInstance> {
  const app = Fastify();
  // Mirror @fastify/view's locals decorator: the reply owns one mutable object,
  // and the view plugin resets it in its own onRequest hook.
  const localsKey = Symbol('csp-test-locals');
  app.decorateReply('locals', {
    getter(this: FastifyReply) {
      const host = this as unknown as Record<symbol, unknown>;
      if (host[localsKey] === undefined) host[localsKey] = {};
      return host[localsKey];
    },
    setter(this: FastifyReply, value: unknown) {
      (this as unknown as Record<symbol, unknown>)[localsKey] = value;
    },
  });
  app.addHook('onRequest', (_req, reply, done) => {
    reply.locals = {};
    done();
  });
  addSecurityHeadersHook(app, () => 'TESTNONCE');
  return app;
}

async function cspHeaderFor(path: string, contentType: string): Promise<Record<string, unknown>> {
  const app = await createApp();
  app.get(path, async (_req, reply) => {
    reply.type(contentType);
    return 'body';
  });
  const res = await app.inject({ method: 'GET', url: path });
  await app.close();
  return res.headers as Record<string, unknown>;
}

describe('Content-Security-Policy header', () => {
  it('emits the complete header string, pinned verbatim', () => {
    // Asserting individual directives cannot catch a REGRESSION IN ORDERING or a
    // silently dropped fallback. The whole serialized value is pinned so any
    // change has to be an intentional edit.
    expect(buildContentSecurityPolicy('TESTNONCE')).toBe(
      [
        "default-src 'self'",
        "script-src 'self' 'nonce-TESTNONCE' 'unsafe-inline' 'unsafe-eval' https://unpkg.com https://cdn.tailwindcss.com https://cdn.jsdelivr.net",
        "style-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com",
        "img-src 'self' data:",
        "font-src 'self'",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "frame-ancestors 'self'",
      ].join('; ')
    );
  });

  it('covers the three directives default-src does not, for legacy parsers', () => {
    // `object-src 'none'` blocks plugin content; `base-uri 'self'` prevents an
    // injected <base> from re-pointing every relative URL; `frame-ancestors`
    // blocks framing. `default-src` alone does none of the three reliably.
    const csp = buildContentSecurityPolicy('TESTNONCE');
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("frame-ancestors 'self'");
  });

  it("keeps 'unsafe-eval' and documents why in ADR-0002", () => {
    // Not because it is safe — because the standard Alpine build evaluates via
    // `AsyncFunction` + `with`, so removing it breaks every `x-data` expression.
    // The test pins the current state so a future removal is a deliberate act.
    expect(buildContentSecurityPolicy('TESTNONCE')).toContain("'unsafe-eval'");
    const adr = readFileSync('docs/adr/ADR-0002-csp-unsafe-eval-and-nonce.md', 'utf8');
    expect(adr).toContain('unsafe-eval');
  });

  it('carries a per-request nonce in script-src (#243)', () => {
    // Re-introduced 2026-12-18 after fixing the reply.locals transport (the
    // hook now runs AFTER @fastify/view's onRequest reset). The browser-level
    // proof that the nonce value reaches the templates is
    // tests/e2e/csp-nonce.e2e.test.ts (ADR-0002 acceptance condition #2).
    expect(buildContentSecurityPolicy('TESTNONCE')).toContain("'nonce-TESTNONCE'");
  });

  it('gives a real response a nonce header that matches the rendered nonce', async () => {
    const app = await createApp();
    app.get('/', async (_req, reply) => {
      reply.type('text/html');
      return `<script nonce="${reply.locals.cspNonce}">1</script>`;
    });
    const res = await app.inject({ method: 'GET', url: '/' });
    await app.close();
    const header = String(res.headers['content-security-policy']);
    const headerNonce = /'nonce-([^']+)'/.exec(header)?.[1];
    expect(headerNonce).toBe('TESTNONCE');
    expect(res.body).toContain(`nonce="${'TESTNONCE'}"`);
  });

  it('omits the nonce source entirely when the nonce is empty (AR-01)', () => {
    // `'nonce-'` is still a nonce-source token under CSP3: it would suppress
    // 'unsafe-inline' for every script while matching nothing. With no usable
    // nonce the header must fall back to the pre-nonce policy instead.
    expect(buildContentSecurityPolicy('')).not.toContain("'nonce-");
    expect(buildContentSecurityPolicy('')).not.toContain('nonce-undefined');
    expect(buildContentSecurityPolicy('')).toContain("'unsafe-inline'");
  });

  it('logs when an HTML render carries nonce="undefined" or a mismatched nonce (TC-01)', async () => {
    const logger = await import('../src/utils/logger.js');
    const spy = vi.spyOn(logger, 'error');
    const app = await createApp();
    app.get('/undef', async (_req, reply) => {
      reply.type('text/html');
      return '<script nonce="undefined">1</script>';
    });
    app.get('/mismatch', async (_req, reply) => {
      reply.type('text/html');
      return '<script nonce="OTHER">1</script>';
    });
    await app.inject({ method: 'GET', url: '/undef' });
    await app.inject({ method: 'GET', url: '/mismatch' });
    await app.close();
    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('CSP nonce missing or mismatched'),
      expect.objectContaining({ url: '/undef' })
    );
    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('CSP nonce missing or mismatched'),
      expect.objectContaining({ url: '/mismatch' })
    );
    spy.mockRestore();
  });

  it('ignores nonce attributes on non-script elements (FC-02)', async () => {
    const logger = await import('../src/utils/logger.js');
    const spy = vi.spyOn(logger, 'error');
    const app = await createApp();
    app.get('/', async (_req, reply) => {
      reply.type('text/html');
      // A non-script element's unrelated nonce attribute must not trip the detector.
      return '<div nonce="OTHER">x</div><script nonce="TESTNONCE">1</script>';
    });
    await app.inject({ method: 'GET', url: '/' });
    await app.close();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('logs at error level when an HTML render carries nonce="" (AR-02)', async () => {
    // Simulates a dependency upgrade moving @fastify/view's locals reset after
    // our hook: the body would render nonce="" while the header had a real
    // nonce. The guard must make that visible rather than silently dead pages.
    const logger = await import('../src/utils/logger.js');
    const spy = vi.spyOn(logger, 'error');
    const app = await createApp();
    app.get('/', async (_req, reply) => {
      reply.type('text/html');
      return '<script nonce="">1</script>';
    });
    await app.inject({ method: 'GET', url: '/' });
    await app.close();
    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('CSP nonce missing or mismatched'),
      expect.objectContaining({ url: '/' })
    );
    spy.mockRestore();
  });
});

describe('Cache-Control on HTML responses', () => {
  it('marks HTML no-store', async () => {
    const headers = await cspHeaderFor('/', 'text/html');
    expect(headers['cache-control']).toBe('no-store');
  });

  it('leaves non-HTML responses cacheable', async () => {
    // Static assets are the expensive ones and carry nothing request-specific.
    const headers = await cspHeaderFor('/data.json', 'application/json');
    expect(headers['cache-control']).toBeUndefined();
  });

  it('still sets the CSP on every response, HTML or not', async () => {
    const headers = await cspHeaderFor('/data.json', 'application/json');
    expect(String(headers['content-security-policy'])).toContain("default-src 'self'");
  });
});

describe('no HTML-emitting path uses an inline event handler', () => {
  /**
   * @intent 内联事件处理器（`onclick=`）无法携带 nonce，而一旦将来真的启用 nonce，
   *   它们会与 `<script>` 一起被 CSP 阻止。本仓库的 5 处已在 2026-12 改为
   *   `data-*` + 事件委托，这条测试防止它们被悄悄改回去。
   *
   *   注意：当前 CSP **没有** nonce，所以 `onclick` 现在是可用的；这条测试守的是
   *   "重新引入 nonce 时不会立刻踩坑"，因此它断言的是**迁移状态**，不是当前可用性。
   */
  it('finds no on*= attribute in src/views', () => {
    const offenders: string[] = [];
    for (const file of listNunjucksFiles('src/views')) {
      const source = readFileSync(file, 'utf8');
      for (const m of source.matchAll(
        /\son(?:click|change|submit|input|load|error|focus|blur|keyup|keydown)\s*=/g
      )) {
        const lineStart = source.lastIndexOf('\n', m.index ?? 0) + 1;
        const line = source.slice(lineStart, (m.index ?? 0) + m[0].length);
        if (/^\s*(\{\{#|\/\/|<!--)/.test(line)) continue;
        offenders.push(`${file}: ${line.trim().slice(0, 60)}`);
      }
    }
    expect(
      offenders,
      `inline handlers would be blocked by a future nonce: ${offenders.join(' | ')}`
    ).toEqual([]);
  });
});

/** Collect `.njk` views. */
function listNunjucksFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listNunjucksFiles(full);
    return entry.name.endsWith('.njk') ? [full] : [];
  });
}

describe('CSP nonce through the real app (#243)', () => {
  it('renders the header nonce into the admin page scripts', async () => {
    // The previous nonce attempt passed exactly this kind of assertion via
    // app.inject() — it compares header and body, but cannot execute JS.
    // The browser-level check lives in tests/e2e/csp-nonce.e2e.test.ts; this
    // one proves the transport (hook order after @fastify/view's locals reset)
    // delivers a real value rather than an empty string in the real app.
    const { buildApp } = await import('../src/server.js');
    const { getSharedTestPrisma } = await import('./helpers/create-test-prisma.js');
    const prisma = await getSharedTestPrisma();
    vi.stubEnv('SESSION_SECRET', 'a'.repeat(32));
    vi.stubEnv('SESSION_SALT', 'bb'.repeat(16));
    vi.stubEnv('ADMIN_API_KEY', 'test-admin-key');
    const result = await buildApp({ prismaFactory: () => prisma });
    await result.fastify.ready();
    try {
      const res = await result.fastify.inject({
        method: 'GET',
        url: '/admin',
        headers: { 'x-admin-key': 'test-admin-key' },
      });
      expect(res.statusCode).toBe(200);
      const header = String(res.headers['content-security-policy']);
      const nonce = /'nonce-([^']+)'/.exec(header)?.[1];
      expect(nonce).toBeTruthy();
      const nonces = Array.from(res.body.matchAll(/<script[^>]*\bnonce="([^"]*)"/g), (m) => m[1]);
      expect(nonces.length).toBeGreaterThan(0);
      for (const n of nonces) expect(n).toBe(nonce);
      // HTMX re-creates inline scripts on fragment swaps; the browser hides the
      // nonce attribute from innerHTML-parsed nodes, so the shell must publish
      // the nonce via htmx.config.inlineScriptNonce (#243).
      expect(res.body).toContain('htmx.config.inlineScriptNonce = document.currentScript');
    } finally {
      await result.fastify.close();
      vi.unstubAllEnvs();
    }
  });
});
