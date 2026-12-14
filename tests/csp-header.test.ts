import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { addSecurityHeadersHook, buildContentSecurityPolicy } from '../src/server.js';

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

/** Mount the PRODUCTION header hook. */
function attach(app: FastifyInstance): void {
  app.decorateReply('locals', {
    getter() {
      return {};
    },
  });
  addSecurityHeadersHook(app);
}

async function cspHeaderFor(path: string, contentType: string): Promise<Record<string, unknown>> {
  const app = Fastify();
  attach(app);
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
    expect(buildContentSecurityPolicy()).toBe(
      [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://unpkg.com https://cdn.tailwindcss.com https://cdn.jsdelivr.net",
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
    const csp = buildContentSecurityPolicy();
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("frame-ancestors 'self'");
  });

  it("keeps 'unsafe-eval' and documents why in ADR-0002", () => {
    // Not because it is safe — because the standard Alpine build evaluates via
    // `AsyncFunction` + `with`, so removing it breaks every `x-data` expression.
    // The test pins the current state so a future removal is a deliberate act.
    expect(buildContentSecurityPolicy()).toContain("'unsafe-eval'");
    const adr = readFileSync('docs/adr/ADR-0002-csp-unsafe-eval-and-nonce.md', 'utf8');
    expect(adr).toContain('unsafe-eval');
  });

  it('assigns no nonce, because nonce transport is not implemented', () => {
    // A `'nonce-…'` without a matching attribute on every inline script BLOCKS
    // those scripts (CSP Level 3). That is exactly what broke the admin UI on
    // 2026-12-14. If a nonce ever returns, this test must be updated together
    // with a passing `typeof window.reanalyzeInterview !== 'undefined'` check.
    expect(buildContentSecurityPolicy()).not.toMatch(/'nonce-/);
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
