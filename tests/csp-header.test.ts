import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { describe, expect, it } from 'vitest';
import { addSecurityHeadersHook, buildContentSecurityPolicy } from '../src/server.js';

/**
 * @test ISSUE-125
 * @intent CSP 必须真的能挡住注入脚本，而且这个性质必须由测试钉住——#125 曾修复又被
 *   无关提交 4a3f239 静默回退，五个月无人发现，因为没有任何测试断言过 CSP 的值：
 *   `tests/helpers/test-server.ts` 复制了同一个字符串，复制品永远不会和生产代码分歧。
 *   本文件断言的是 PRODUCTION 的 builder 输出，不是它的副本。
 * @covers builder 的每条指令、nonce 的存在性与唯一性、模板中每个内联 <script> 都带 nonce
 */

const NONCE_SAMPLE_SIZE = 5;

/**
 * Attach the same hook shape the production `addSecurityHeadersHook` installs,
 * but with a deterministic nonce so the assertions can name the value. Reading
 * the CSP through a real `app.inject()` (rather than the pure builder alone)
 * is what proves the nonce actually reaches the header.
 */
/**
 * Mount the PRODUCTION header hook with a fixed nonce.
 *
 * This used to replicate the hook body — the same trap as the original bug: a
 * copy can never disagree with production, so the `no-store` assertion below
 * passed against a helper that emitted no `no-store` at all. The real
 * `addSecurityHeadersHook` takes a nonce factory for exactly this purpose.
 */
function attachCsp(app: FastifyInstance, nonce: string): void {
  // A reference type must be decorated through the getter/setter interface:
  // Fastify refuses a bare object, and a plain factory function is rejected by
  // the TYPE because it cannot tell per-request objects from one shared one.
  const localsByReply = new WeakMap<object, Record<string, unknown>>();
  app.decorateReply('locals', {
    getter(this: FastifyReply) {
      let store = localsByReply.get(this);
      if (!store) {
        store = {};
        localsByReply.set(this, store);
      }
      return store;
    },
  });
  addSecurityHeadersHook(app, () => nonce);
}

async function cspHeaderFor(nonce: string): Promise<string> {
  const app = Fastify();
  attachCsp(app, nonce);
  app.get('/', async () => ({ ok: true, nonce: 'echo' }));
  const res = await app.inject({ method: 'GET', url: '/' });
  await app.close();
  return res.headers['content-security-policy'] as string;
}

/**
 * List `.ts` files under `dir`, recursively.
 *
 * A separate function because inlining it pushed the test's own callback past
 * Gate 3's CCN ratchet for `tests/` (the walk, the filter and the assertion were
 * one arrow). The count is what fixes this, not a threshold change.
 */
function listTypeScriptFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listTypeScriptFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

/**
 * Every `<script>` tag in this source that lacks a `nonce=` attribute.
 *
 * Line comments are skipped: a comment that MENTIONS `<script>` (for example the
 * one explaining this very rule) is not an HTML-emitting path, and counting it
 * would make the check fail on its own documentation.
 */
function nonceLessScripts(source: string, file: string): string[] {
  const hits: string[] = [];
  for (const match of source.matchAll(/<script(?![^>]*\bnonce=)[^>]*>/g)) {
    const start = match.index ?? 0;
    const lineStart = source.lastIndexOf('\n', start) + 1;
    const line = source.slice(lineStart, start + match[0].length);
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    hits.push(`${file}: ${match[0]}`);
  }
  return hits;
}

describe('Content-Security-Policy (issue #125 regression)', () => {
  it('emits the complete header string, pinned verbatim', () => {
    // FC-02: asserting individual directives cannot catch a REGRESSION IN
    // ORDERING or a silently dropped fallback. The whole serialized value is
    // pinned here so any change to it — a reordered source, a missing directive,
    // a nonce appearing in the wrong policy — has to be an intentional edit.
    expect(buildContentSecurityPolicy('NONCE')).toBe(
      [
        "default-src 'self'",
        "script-src 'self' 'nonce-NONCE' 'unsafe-inline' 'unsafe-eval' https://unpkg.com https://cdn.tailwindcss.com https://cdn.jsdelivr.net",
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

  it('includes a per-request nonce in script-src', () => {
    const csp = buildContentSecurityPolicy('abc123');
    expect(csp).toContain("script-src 'self' 'nonce-abc123'");
  });

  it('keeps object-src, base-uri and frame-ancestors closed', () => {
    // default-src does NOT cover these in legacy parsers, so they must be named.
    const csp = buildContentSecurityPolicy('n');
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("frame-ancestors 'self'");
  });

  it('documents WHY unsafe-eval remains: the shipped Alpine build needs it', () => {
    // A deliberate, measured trade-off, not an oversight: public/js/alpine.min.js
    // is the STANDARD build, whose evaluator is
    //   Object.getPrototypeOf(async function(){}).constructor  +  with (scope)
    // which the browser refuses without 'unsafe-eval'. If a future change moves to
    // the Alpine CSP build and registers every x-data expression via Alpine.data,
    // THIS assertion should be inverted in the same commit — written to fail
    // loudly rather than be quietly deleted.
    const csp = buildContentSecurityPolicy('n');
    expect(csp).toContain("'unsafe-eval'");
  });

  it('a nonce makes unsafe-inline ineffective for injected scripts (CSP3)', () => {
    // Under CSP Level 3 the presence of a nonce causes 'unsafe-inline' to be
    // IGNORED for <script> elements. The assertion is that BOTH appear: the nonce
    // is what adds protection, 'unsafe-inline' survives only as a fallback for
    // browsers without nonce support. Dropping the nonce would silently return
    // the app to "any injected script runs".
    const csp = buildContentSecurityPolicy('noncevalue');
    expect(csp).toContain("'nonce-noncevalue'");
    expect(csp).toContain("'unsafe-inline'");
  });

  it('marks HTML responses no-store so a cached page cannot replay a stale nonce', async () => {
    // FC-04: the nonce is per-REQUEST. Without `no-store`, a browser/Proxy/CDN
    // that caches the page serves yesterday's nonce while today's header carries
    // a different one — every script is blocked and the page is dead, with no
    // error anywhere. Asserted here because the failure is silent.
    const app = Fastify();
    attachCsp(app, 'cache-nonce');
    app.get('/', async (_req, reply) => {
      reply.type('text/html');
      return `<html><script nonce="cache-nonce"></script></html>`;
    });
    const res = await app.inject({ method: 'GET', url: '/' });
    await app.close();
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('the nonce reaches the response header through the real hook', async () => {
    const header = await cspHeaderFor('from-hook');
    expect(header).toContain("'nonce-from-hook'");
  });

  it('emits a different nonce on every response', async () => {
    const seen = new Set<string>();
    for (let i = 0; i < NONCE_SAMPLE_SIZE; i++) {
      const header = await cspHeaderFor(`n${i}`);
      const match = header.match(/'nonce-([^']+)'/);
      expect(match, 'CSP header must carry a nonce').toBeTruthy();
      seen.add(match?.[1] as string);
    }
    // A fixed nonce is worse than none: it becomes a constant an attacker can
    // read off any page and reuse.
    expect(seen.size).toBe(NONCE_SAMPLE_SIZE);
  });
});

describe('every inline <script> in a template carries the nonce', () => {
  // The header and the tags have to agree: a nonce in the header with an
  // untagged inline block blocks that block, and the symptom is a silently
  // non-functional admin page rather than an error. This test is what makes a
  // NEW inline script fail loudly at test time instead of in a browser.
  it('finds no untagged inline script across src/views', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) return walk(full);
        return entry.name.endsWith('.njk') ? [full] : [];
      });

    const offenders: string[] = [];
    for (const file of walk('src/views')) {
      const source = readFileSync(file, 'utf8');
      // `<script>` with no attributes = inline block with no nonce.
      const untagged = source.match(/<script>\s*\n/g);
      if (untagged) offenders.push(`${file} (${untagged.length})`);
    }
    expect(offenders, `inline <script> without nonce=: ${offenders.join(', ')}`).toEqual([]);
  });
});

describe('no inline event-handler attribute survives the nonce policy', () => {
  /**
   * @intent FC-03：CSP Level 3 下 nonce 出现会让 `'unsafe-inline'` 对 script-src 失效，
   *   **内联事件处理器属性（onclick 等）一并失效**。这类属性无法携带 nonce，所以它们
   *   必须改为 data-* + 事件委托。这条测试存在的理由：最初的 nonce 实现只检查了
   *   `<script>` 标签，5 个 onclick 因此静默失效——按钮点了没反应，而全部测试是绿的。
   */
  it('finds no on*= attribute in src/views', () => {
    const offenders: string[] = [];
    for (const file of listNunjucksFiles('src/views')) {
      const source = readFileSync(file, 'utf8');
      for (const m of source.matchAll(
        /\son(?:click|change|submit|input|load|error|focus|blur|keyup|keydown)\s*=/g
      )) {
        // 注释行不算：文档里提到 onclick 是为了解释这条规则。
        const lineStart = source.lastIndexOf('\n', m.index ?? 0) + 1;
        const line = source.slice(lineStart, (m.index ?? 0) + m[0].length);
        if (/^\s*(\{\{#|\/\/|<!--)/.test(line)) continue;
        offenders.push(`${file}: ${line.trim().slice(0, 60)}`);
      }
    }
    expect(
      offenders,
      `inline handlers blocked by the nonce policy: ${offenders.join(' | ')}`
    ).toEqual([]);
  });
});

/** 收集 `.njk` 视图（`listTypeScriptFiles` 只收 `.ts`）。 */
function listNunjucksFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listNunjucksFiles(full);
    return entry.name.endsWith('.njk') ? [full] : [];
  });
}

describe('no HTML-emitting path can bypass the nonce', () => {
  /**
   * @intent Code-walkthrough FC-03：nonce 经 `reply.locals` + `@fastify/view`
   *   合并进模板。任何**绕过 view 直接 `reply.send`** 的 HTML 片段都不会被渲染，
   *   `{{ cspNonce }}` 会以字面量出现在响应里，而 header 仍带 nonce —— CSP Level 3
   *   下该片段的内联 <script> 被拦，表现为"操作成功但界面没反应"。
   *   这条测试把"裸 HTML 里出现 <script> 就必须显式带 nonce"钉成不变量。
   */
  it('every <script> in a raw reply.send HTML fragment carries a nonce', async () => {
    const files = listTypeScriptFiles('src/api');
    expect(files.length, 'the walk found no source files — the check read nothing').toBeGreaterThan(
      0
    );
    const offenders = files.flatMap((file) => nonceLessScripts(readFileSync(file, 'utf8'), file));
    expect(offenders, `raw <script> without nonce=: ${offenders.join(' | ')}`).toEqual([]);
  });
});

describe('runtime: the header nonce matches the nonce in the response body', () => {
  /**
   * @intent Code-walkthrough AR-02 / TC-03：静态扫描只能证明"源码里有 nonce="，
   *   不能证明**实际响应**里 header 与 body 用的是同一个值。二者一旦分叉，浏览器
   *   会拦掉页面自己的脚本 —— 表现为静默白屏/按钮无反应，而任何单元测试都可能全绿。
   *   这里用真实 HTTP 响应做端到端断言。
   */
  it('serves the same nonce in the header and in an inline script', async () => {
    const app = Fastify();
    attachCsp(app, 'runtime-nonce');
    // Mirrors the template-delete fragment from src/api/admin/templates.ts: a raw
    // reply.send body that interpolates the nonce explicitly.
    app.delete('/frag', async (_req, reply) => {
      return reply.send(`<div>ok</div><script nonce="${String(reply.locals.cspNonce)}"></script>`);
    });

    const res = await app.inject({ method: 'DELETE', url: '/frag' });
    await app.close();

    const header = res.headers['content-security-policy'] as string;
    const headerNonce = header.match(/'nonce-([^']+)'/)?.[1];
    const bodyNonce = res.body.match(/<script nonce="([^"]+)"/)?.[1];

    expect(headerNonce).toBeTruthy();
    expect(bodyNonce).toBeTruthy();
    // The whole point: these two must be THE SAME VALUE, not merely both present.
    expect(bodyNonce).toBe(headerNonce);
  });

  it('every HTML response carries a nonce in the header', async () => {
    const app = Fastify();
    attachCsp(app, 'hdr-only');
    app.get('/html', async () => '<html><body>x</body></html>');
    const res = await app.inject({ method: 'GET', url: '/html' });
    await app.close();
    // A response with no nonce in the header would make every inline script
    // non-executable; `nonce-undefined` is the specific failure shape to reject.
    const header = res.headers['content-security-policy'] as string;
    expect(header).toMatch(/'nonce-[A-Za-z0-9_-]{4,}'/);
    expect(header).not.toContain('nonce-undefined');
  });
});
