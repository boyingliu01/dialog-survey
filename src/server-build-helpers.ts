// @no-test-required: these helpers were extracted verbatim from src/server.ts;
// their behaviour is exercised by tests/server.test.ts, tests/csp-header.test.ts,
// tests/helpers/test-server.ts, tests/logger-degraded.test.ts and the new
// tests/export-grouping.test.ts. A co-located test file would restate those suites.
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyServerOptions } from 'fastify';
import nunjucks from 'nunjucks';
import { metricsOnRequest, metricsOnResponse, metricsRoutes } from './api/metrics.js';
import { error } from './utils/logger.js';
import { renderMarkdown } from './utils/markdown.js';

const NODE_ENV = process.env['NODE_ENV'] || 'development';
const LOG_LEVEL = process.env['LOG_LEVEL'] || (NODE_ENV === 'production' ? 'info' : 'debug');

export function createFastify(options: FastifyServerOptions): FastifyInstance {
  return Fastify(options);
}

/**
 * Whether an optional dependency can be resolved at runtime.
 *
 * Used for packages that are dev-only but guarded by a runtime branch: a deployed
 * tree legitimately lacks them (issue #210 prunes devDependencies), so the branch
 * must degrade instead of throwing. `createRequire` is used because the logger
 * config is built synchronously and `import()` would force it async.
 */
export function isPackageResolvable(name: string): boolean {
  try {
    createRequire(import.meta.url).resolve(name);
    return true;
  } catch {
    return false;
  }
}

export function createLoggerConfig(isProduction: boolean): Record<string, unknown> {
  if (isProduction) {
    return { level: LOG_LEVEL };
  }
  // `pino-pretty` is a devDependency. A production image prunes devDependencies
  // (issue #210), so a container started without NODE_ENV=production would die at
  // boot with "unable to determine transport target for 'pino-pretty'". Pretty
  // logs are a developer convenience, never a startup requirement, so fall back
  // to plain JSON when the package is not installed.
  if (!isPackageResolvable('pino-pretty')) {
    return { level: LOG_LEVEL };
  }
  return {
    level: LOG_LEVEL,
    transport: {
      target: 'pino-pretty',
      options: {
        translateTime: 'HH:MM:ss Z',
        ignore: 'pid,hostname',
      },
    },
  };
}

/** Minimal nunjucks engine shape used by @fastify/view (configure + filters). */
interface NunjucksEngine {
  configure(templatesDir: string | string[], opts: Record<string, unknown>): nunjucks.Environment;
}

export function createNunjucksEngine(): NunjucksEngine {
  return {
    ...nunjucks,
    configure(templatesDir: string | string[], opts: Record<string, unknown>) {
      const env = nunjucks.configure(templatesDir, opts);
      env.addFilter('date', (input: Date | string | null, format?: string) => {
        if (!input) return '';
        const date = new Date(input);
        if (Number.isNaN(date.getTime())) return '';
        const yyyy = date.getFullYear();
        const mm = String(date.getMonth() + 1).padStart(2, '0');
        const dd = String(date.getDate()).padStart(2, '0');
        const HH = String(date.getHours()).padStart(2, '0');
        const MM = String(date.getMinutes()).padStart(2, '0');
        if (format === 'Y-m-d H:i') return `${yyyy}-${mm}-${dd} ${HH}:${MM}`;
        return `${yyyy}-${mm}-${dd}`;
      });
      env.addFilter('markdown', (input: string | null | undefined) => renderMarkdown(input));
      return env;
    },
  };
}

export function assertSessionEnv(): { secret: string; salt: string } {
  const secret = process.env['SESSION_SECRET'];
  if (!secret || secret.length < 32) {
    throw new Error('SESSION_SECRET must be at least 32 characters');
  }
  const salt = process.env['SESSION_SALT'];
  if (!salt) {
    throw new Error('SESSION_SALT environment variable is required');
  }
  return { secret, salt };
}

/**
 * Catch a bcrypt hash that docker compose's `env_file` interpolation has eaten
 * before it ever reaches `bcrypt.compare` (issue #214).
 *
 * `docker-compose.yml` loads `.env` through `env_file:`, and compose performs
 * variable interpolation on those values. A bcrypt hash looks like
 * `$2b$12$<salt><digest>`, so `$2b` and `$12` are read as (undefined) variables
 * and replaced with the empty string. What arrives in the container is
 * `$$12$...`-shaped garbage: non-empty, present, and impossible to match. The
 * symptom is a permanent 401 on the admin login with nothing in any log
 * pointing at the cause.
 *
 * Warn rather than throw: an operator who set the variable to something else is
 * free to do so, and the login route now reports the malformed-hash case
 * explicitly. A *truncated* hash is recognisable and gets a message naming the
 * fix.
 */
export function checkAdminPasswordHash(): void {
  const hash = process.env['ADMIN_PASSWORD_HASH'];
  if (!hash) return;

  if (/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(hash)) return;

  error(
    'ADMIN_PASSWORD_HASH is not a valid bcrypt hash — admin login will fail for every password. ' +
      'If this deployment uses docker compose, its `env_file` interpolation consumes the `$` signs: ' +
      'write every `$` in the hash as `$$` in .env (issue #214).',
    { length: hash.length, prefix: hash.slice(0, 4) }
  );
}

/**
 * Build the Content-Security-Policy header value for a request.
 *
 * ── WHY 'unsafe-eval' IS STILL HERE (issue #125) ─────────────────────────────
 * #125 asked for `unsafe-eval` to be removed and was closed by 95803a8, which
 * did remove it. `4a3f239` — a "batch CSV import" feature commit, unrelated to
 * security — silently put it back, and nothing noticed for five months because
 * no test asserts the CSP value: `tests/helpers/test-server.ts` COPIES the same
 * string instead of checking it, so it could never disagree with production.
 *
 * The reason the removal does not stick is mechanical, not political. This app
 * ships the STANDARD Alpine build (`public/js/alpine.min.js`), whose evaluator is
 *
 *     let r = Object.getPrototypeOf(async function () {}).constructor;
 *     new r(['__self', 'scope'],
 *           `with (scope) { __self.result = ${n} }; ... return __self.result;`)
 *
 * — an `AsyncFunction` constructor plus `with`, both of which the browser
 * rejects under a CSP without `unsafe-eval`. Measured against the committed
 * bundle 2026-12-07. Dropping `unsafe-eval` does not harden this app; it breaks
 * every `x-data` expression in the admin tree (`x-data="toggleNode(true)"`).
 * Real removal requires migrating to the Alpine CSP build AND registering each
 * expression via `Alpine.data` — a UI rewrite, tracked as follow-up work rather
 * than pretended at here.
 *
 * ── WHAT ACTUALLY HARDENS IT ─────────────────────────────────────────────────
 * A per-request `nonce-…` in `script-src`. Under CSP Level 3, once a nonce (or
 * hash) is present the browser IGNORES `'unsafe-inline'` for script elements —
 * so an injected `<script>` or event handler no longer executes, while our own
 * tagged inline blocks keep working. `unsafe-eval` is orthogonal to that: it
 * governs `eval`/`Function`, not inline `<script>` elements, so the remaining
 * gap is narrowed from "any injected script runs" to "the app's own Alpine
 * expressions may eval". That is a real reduction in XSS capability and it does
 * not require touching a single template's behaviour.
 *
 * `object-src 'none'` and `base-uri 'self'` close two holes that `default-src`
 * alone leaves to legacy-parser behaviour.
 *
 * @param nonce Per-request random token, also exposed to templates as `cspNonce`.
 */
export function buildContentSecurityPolicy(nonce: string): string {
  // `'unsafe-inline'` stays in the list for ONE reason: it is the fallback for
  // browsers without CSP Level 3 nonce support. Level-3 browsers ignore it
  // whenever a nonce is present; older ones still get the old behaviour rather
  // than a blank page.
  //
  // An EMPTY nonce omits the nonce source entirely (#243 AR-01): `'nonce-'`
  // is still a nonce-source token under CSP Level 3, so it would suppress
  // `'unsafe-inline'` for every script while matching nothing — the header
  // would block the app's own inline scripts. Without a nonce the header is
  // the pre-nonce policy: functional, and at least consistent with the body.
  const nonceSource = nonce ? ` 'nonce-${nonce}'` : '';
  return [
    "default-src 'self'",
    `script-src 'self'${nonceSource} 'unsafe-inline' 'unsafe-eval' https://unpkg.com https://cdn.tailwindcss.com https://cdn.jsdelivr.net`,
    "style-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'self'",
  ].join('; ');
}

/**
 * `reply.locals` is a @fastify/view convention rather than a Fastify core field:
 * the plugin merges it into every render (`Object.assign({}, defaultCtx,
 * this.locals, data)`) but does not ship a type for it, and decorating a
 * non-existent property with `decorateReply` would hand the plugin an object it
 * then mutates per request. Declaring it here keeps the nonce transport typed
 * and confined to the one place that uses it.
 */
declare module 'fastify' {
  interface FastifyReply {
    locals: Record<string, unknown> & { cspNonce?: string };
  }
}

/**
 * Per-request CSP nonce.
 *
 * The entropy source is `crypto.randomBytes` (Node's CSPRNG), not `Math.random`:
 * a predictable nonce is equivalent to no nonce, because an attacker who can
 * guess it can tag their own injected script with it. 16 bytes = 128 bits,
 * base64url so it is CSP-safe.
 */
function createCspNonce(): string {
  return randomBytes(16).toString('base64url');
}

export function addSecurityHeadersHook(
  fastify: FastifyInstance,
  nonceFactory: () => string = createCspNonce
): void {
  // Registered AFTER @fastify/view: its own onRequest resets `reply.locals = {}`
  // on every request, so a hook registered before the plugin would have its value
  // wiped (that is exactly how the first nonce attempt broke the admin UI). This
  // hook runs later and sets the value the view plugin will merge into the render
  // context as `cspNonce` (the same object `{{ cspNonce }}` reads in templates).
  fastify.addHook('onRequest', (_request, reply, done) => {
    reply.locals.cspNonce = nonceFactory();
    done();
  });
  fastify.addHook('onSend', (_request, reply, payload, done) => {
    detectLostNonce(reply, payload);
    applySecurityHeaders(reply);
    done(null, payload);
  });
}

/**
 * Fail loud when a render lost the nonce (#243 AR-02 / TC-01 / FC-02 / FC-03).
 *
 * The transport depends on hook ORDER relative to @fastify/view's own onRequest
 * reset. That ordering is an implementation detail of a dependency; if an
 * upgrade moves the reset (e.g. into onSend), every page would render
 * `nonce=""` while the header advertises a real nonce — scripts blocked, UI
 * silently dead, and only a real browser would notice. Logging at error level
 * here turns that silent breakage into a visible one on the first request.
 *
 * Scope: only `<script>` tags are inspected, and only the nonce attribute on
 * them — a `nonce` attribute elsewhere on the page is unrelated to CSP and must
 * not trip the detector (FC-02). When the hook never ran, `expected` is absent
 * and the check reports the missing transport loudly (FC-03); it never
 * conflates "no nonce rendered" with "a different nonce rendered".
 */
function detectLostNonce(reply: FastifyReply, payload: unknown): void {
  if (!isHtmlResponse(reply) || typeof payload !== 'string') return;
  const expected = reply.locals.cspNonce;
  const scriptNonces = Array.from(
    payload.matchAll(/<script\b[^>]*\bnonce="([^"]*)"/g),
    (m) => m[1]
  );
  if (scriptNonces.length === 0) return;
  const allMatch =
    typeof expected === 'string' &&
    expected.length > 0 &&
    scriptNonces.every((value) => value === expected);
  if (allMatch) return;
  error(
    'CSP nonce missing or mismatched on <script> tags — the nonce hook no longer runs after @fastify/view reset reply.locals',
    { url: reply.request.url }
  );
}

function applySecurityHeaders(reply: FastifyReply): void {
  if (isHtmlResponse(reply)) reply.header('Cache-Control', 'no-store');
  reply.header(
    'Content-Security-Policy',
    // `?? ''` is unreachable in practice (onRequest always ran), but a header
    // built from `undefined` would read `nonce-undefined` — a valid-looking CSP
    // that silently matches nothing. An empty nonce is at least visibly wrong.
    buildContentSecurityPolicy(reply.locals.cspNonce ?? '')
  );
}

/** True when this response carries an HTML body. */
function isHtmlResponse(reply: FastifyReply): boolean {
  return String(reply.getHeader('content-type') ?? '').includes('text/html');
}

/**
 * Accept XML and CSV bodies as opaque strings.
 *
 * The parser discards the body on purpose: these content types are only ever
 * ANNOUNCED by integrations that also send the payload elsewhere (a callback probe,
 * an upload's metadata), and Fastify refuses an unknown content type outright.
 * Accepting them costs nothing and keeps those callers from 415ing.
 */
export function registerBodyParsers(fastify: FastifyInstance): void {
  fastify.addContentTypeParser(
    ['application/xml', 'text/xml', 'text/csv'],
    { parseAs: 'string' },
    (_req, _body, done) => {
      done(null, '');
    }
  );
}

/**
 * HTTP metrics hooks plus the /metrics endpoint (issue #178).
 *
 * Registered at the ROOT context so every child context inherits them on ready();
 * the placement here is for readability, not for hook scoping.
 */
export async function registerObservability(fastify: FastifyInstance): Promise<void> {
  await fastify.register(metricsRoutes);
  fastify.addHook('onRequest', metricsOnRequest);
  fastify.addHook('onResponse', metricsOnResponse);
}
