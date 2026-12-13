import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { basename, dirname, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import cors from '@fastify/cors';
import csrfProtection from '@fastify/csrf-protection';
import fastifyFormbody from '@fastify/formbody';
import fastifyMultipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import secureSession from '@fastify/secure-session';
import fastifyStatic from '@fastify/static';
import fastifyView from '@fastify/view';
import dotenv from 'dotenv';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyServerOptions } from 'fastify';
import nunjucks from 'nunjucks';
import type { PrismaClient } from './utils/prisma-client.js';
import { createPrismaClient } from './utils/prisma-factory.js';

// Load .env for DEFAULTS only. Process-injected environment variables
// (PM2 env_production/env_staging, container env, systemd EnvironmentFile, CI)
// MUST win over values in .env, so .env never overrides keys that already
// exist. The previous `override: true` silently discarded PM2-injected
// PORT/NODE_ENV and secrets, making the documented staging/second-instance
// deployment impossible (issue #192).
dotenv.config({ override: false });
import cron from 'node-cron';
import { adminTemplatesRoutes } from './api/admin-templates.js';
import { analysisRoutes } from './api/analysis.js';
import { healthRoutes } from './api/health.js';
import { metricsOnRequest, metricsOnResponse, metricsRoutes } from './api/metrics.js';
import { interviewPlanRoutes, isAdministrativePlanMutation } from './api/plans.js';
import { templateRoutes } from './api/templates.js';
import { DEFAULT_SESSION_MAX_AGE } from './config/constants.js';
import { dingTalkCredentialsFromEnv } from './integrations/dingtalk/client.js';
import { DingTalkMessageSender, messageSender } from './integrations/dingtalk/message-sender.js';
import { DingTalkStreamClient } from './integrations/dingtalk/stream-client.js';
import { tokenManager } from './integrations/dingtalk/token-manager.js';
import { DatabaseHealthRepository } from './repositories/database-health.repository.js';
import { InterviewPlanRepository } from './repositories/interview-plan.repository.js';
import { InterviewStateRepository } from './repositories/interview-state.repository.js';
import { InterviewRepository } from './repositories/interview.repository.js';
import { TemplateRepository } from './repositories/template.repository.js';
import { adminAuthRoutes } from './routes/admin-auth.js';
import {
  closePreservingPrimaryError,
  createApplicationCleanup,
  registerSignalHandlers,
  startApplication,
} from './server-lifecycle.js';
import { AnalysisService } from './services/analysis.service.js';
import { AnalyticsService } from './services/analytics.service.js';
import { AuditCleanupService } from './services/audit-cleanup.service.js';
import { ExportService } from './services/export.service.js';
import { InterviewPlanService } from './services/interview-plan.service.js';
import { InterviewTimeoutService } from './services/interview-timeout.service.js';
import { logStartupConfigSummary } from './services/startup-config-check.js';
import { type StreamMessage, processStreamMessage } from './services/stream-message.service.js';
import { TemplateDimensionService } from './services/template-dimension.service.js';
import { getAppVersion } from './utils/app-version.js';
import { error, info, warn } from './utils/logger.js';
import { renderMarkdown } from './utils/markdown.js';
import { resolveAssetRoots } from './utils/path-resolver.js';
import { createVerifyApiKey, securityMiddleware } from './utils/security.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DB_CHECK_TIMEOUT_MS = 5000;
const NODE_ENV = process.env['NODE_ENV'] || 'development';
const LOG_LEVEL = process.env['LOG_LEVEL'] || (NODE_ENV === 'production' ? 'info' : 'debug');

type BuildAppOptions = {
  readonly fastifyFactory?: (options: FastifyServerOptions) => FastifyInstance;
  readonly prismaFactory?: () => PrismaClient;
};

export function createFastify(options: FastifyServerOptions): FastifyInstance {
  return Fastify(options);
}

export async function checkDatabaseConnection(
  prismaFactory: () => PrismaClient = createPrismaClient
): Promise<boolean> {
  let prisma: PrismaClient | undefined;

  try {
    prisma = prismaFactory();
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Database connection timeout')), DB_CHECK_TIMEOUT_MS)
      ),
    ]);
    info('Database connection OK');
    return true;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    error('Database connection FAILED', { error: errMsg });
    error('PostgreSQL must be running before starting the server');
    error('Run: sudo systemctl start postgresql');
    return false;
  } finally {
    if (prisma) {
      await prisma.$disconnect();
    }
  }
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

function createLoggerConfig(isProduction: boolean): Record<string, unknown> {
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

function createNunjucksEngine(): NunjucksEngine {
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

function createDingTalkStreamClientOrWarn(): DingTalkStreamClient | undefined {
  // Resolve through the shared helper rather than the raw env reads. This gate
  // decides whether a Stream client is built at all, so keying it on one
  // spelling reintroduces #204 one level up: a deployment configured with
  // DINGTALK_APP_KEY/APP_SECRET would take the credential-free path and never
  // attempt the socket — the same silent-bot symptom the issue describes,
  // just with a different excuse in the log.
  const { appKey, appSecret } = dingTalkCredentialsFromEnv();
  const configured = !!(appKey && appSecret);
  if (!configured) {
    warn(
      'DingTalk credentials not configured: starting credential-free (read-only; no stream, no outbound messages)'
    );
    return undefined;
  }
  return DingTalkStreamClient.fromEnv();
}

function assertSessionEnv(): { secret: string; salt: string } {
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
function checkAdminPasswordHash(): void {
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
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'unsafe-inline' 'unsafe-eval' https://unpkg.com https://cdn.tailwindcss.com https://cdn.jsdelivr.net`,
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
 * Per-request CSP nonce.
 *
 * **Entropy source: `crypto.randomBytes`** — Node's CSPRNG (`node:crypto`), not
 * `Math.random`. A predictable nonce is equivalent to no nonce, because an
 * attacker who can guess it can tag their own injected script with it. 16 bytes
 * = 128 bits, base64url so it needs no padding and contains only CSP-safe
 * characters.
 *
 * (A test asserting five samples differ proves uniqueness, not unpredictability —
 * `Math.random` would pass that. The guarantee comes from the primitive, stated
 * here so a future refactor cannot quietly downgrade it.)
 */
function createCspNonce(): string {
  return randomBytes(16).toString('base64url');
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

export function addSecurityHeadersHook(
  fastify: FastifyInstance,
  /**
   * Nonce source. Production uses `createCspNonce` (crypto.randomBytes); tests
   * pass a fixed value so they can assert the exact header and body without
   * re-implementing the hook. A test that REPLICATES the hook cannot disagree
   * with it — that is the trap this file's original bug fell into.
   */
  nonceFactory: () => string = createCspNonce
): void {
  // The nonce is generated per request and published on `reply.locals`, which
  // @fastify/view merges into EVERY render (`Object.assign({}, defaultCtx,
  // this.locals, data)`), so `{{ cspNonce }}` is available in every template
  // without changing a single route. Generating it in onSend would be too late:
  // templates render before onSend runs, and a header without a matching tag
  // attribute would block the app's own scripts and render a blank page.
  fastify.addHook('onRequest', (_request, reply, done) => {
    reply.locals.cspNonce = nonceFactory();
    done();
  });
  fastify.addHook('onSend', (_request, reply, payload, done) => {
    applySecurityHeaders(reply);
    done(null, payload);
  });
}

/**
 * Attach the CSP header and, for HTML, forbid caching it.
 *
 * FC-04: a per-request nonce is only correct if the HTML carrying it is not
 * reused. A cached page replays the PREVIOUS response's nonce while the new
 * response's header advertises a different one, and the browser then blocks
 * every script on the page — a fully broken UI from a stale cache entry, with
 * nothing in the logs. `no-store` is the only directive that covers browser
 * cache, intermediate proxies and CDNs uniformly; `no-cache` still allows
 * storage and would reintroduce the replay whenever revalidation is skipped.
 *
 * Scope: HTML only. Static assets under `/js` and `/css` keep their normal
 * caching — they are not nonce-bearing and are the expensive ones.
 *
 * Extracted from the onSend arrow so that function stays a single statement:
 * the `if` pushed it past Gate 3's CCN ratchet.
 */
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

interface ApiRouteDeps {
  templateRepo: TemplateRepository;
  interviewRepo: InterviewRepository;
  interviewPlanRepo: InterviewPlanRepository;
  interviewPlanService: InterviewPlanService;
  analysisService: AnalysisService;
  analyticsService: AnalyticsService;
  exportService: ExportService;
  databaseHealth: DatabaseHealthRepository;
  templateDimensionService: TemplateDimensionService;
}

async function registerApiRoutes(
  fastify: FastifyInstance,
  deps: ApiRouteDeps,
  verifyApiKey: ReturnType<typeof createVerifyApiKey>
): Promise<void> {
  await fastify.register(healthRoutes, { databaseHealth: deps.databaseHealth });

  await fastify.register(async (api) => {
    api.addHook('preHandler', async (request, reply) => {
      if (
        isAdministrativePlanMutation(request.method, request.url) &&
        request.headers['x-api-key'] === undefined
      )
        return;
      await verifyApiKey(request, reply);
    });
    await api.register(interviewPlanRoutes, {
      interviewPlanService: deps.interviewPlanService,
      interviewPlanRepo: deps.interviewPlanRepo,
    });
    await api.register(templateRoutes, {
      templateRepo: deps.templateRepo,
      templateDimensionService: deps.templateDimensionService,
    });
    await api.register(analysisRoutes, { analysisService: deps.analysisService });
  });

  await fastify.register(adminTemplatesRoutes, {
    templateRepo: deps.templateRepo,
    interviewPlanService: deps.interviewPlanService,
    interviewRepo: deps.interviewRepo,
    analysisService: deps.analysisService,
    analyticsService: deps.analyticsService,
    exportService: deps.exportService,
    interviewPlanRepo: deps.interviewPlanRepo,
    templateDimensionService: deps.templateDimensionService,
  });
}

/**
 * Accept XML and CSV bodies as opaque strings.
 *
 * The parser discards the body on purpose: these content types are only ever
 * ANNOUNCED by integrations that also send the payload elsewhere (a callback probe,
 * an upload's metadata), and Fastify refuses an unknown content type outright.
 * Accepting them costs nothing and keeps those callers from 415ing.
 */
function registerBodyParsers(fastify: FastifyInstance): void {
  fastify.addContentTypeParser(
    ['application/xml', 'text/xml', 'text/csv'],
    { parseAs: 'string' },
    (_req, _body, done) => {
      done(null, '');
    }
  );
}

/** Static files, CORS, form/multipart parsing and the Nunjucks view engine. */
async function registerViewPlugins(fastify: FastifyInstance): Promise<void> {
  const { viewsDir, staticRoot } = resolveAssetRoots(__dirname);
  await fastify.register(fastifyStatic, { root: staticRoot, prefix: '/' });
  await fastify.register(cors, { origin: true });
  await fastify.register(fastifyFormbody);
  await fastify.register(fastifyMultipart, {
    limits: { fileSize: 1 * 1024 * 1024, parts: 1 },
  });

  await fastify.register(fastifyView, {
    engine: { nunjucks: createNunjucksEngine() as unknown as typeof nunjucks },
    templates: viewsDir,
    options: { autoescape: true, noCache: true },
  });
}

/** Wire every service the API routes need onto one Prisma client. */
function buildRouteDeps(prisma: PrismaClient): ApiRouteDeps {
  return {
    templateRepo: new TemplateRepository(prisma),
    interviewRepo: new InterviewRepository(prisma),
    interviewPlanRepo: new InterviewPlanRepository(prisma),
    interviewPlanService: new InterviewPlanService(
      prisma,
      undefined,
      createDingTalkStreamClientOrWarn(),
      tokenManager
    ),
    analysisService: new AnalysisService(prisma),
    analyticsService: new AnalyticsService(prisma),
    exportService: new ExportService(prisma),
    databaseHealth: new DatabaseHealthRepository(prisma),
    templateDimensionService: new TemplateDimensionService(prisma),
  };
}

/**
 * Security middleware, the encrypted session, CSRF and security headers.
 *
 * The CSRF secret must live in the encrypted session rather than a JS-readable
 * cookie: the plugin's default puts it in a cookie any script on the page can read,
 * which defeats the point of a CSRF token.
 */
async function registerSecurityPlugins(
  fastify: FastifyInstance,
  prisma: PrismaClient
): Promise<void> {
  await securityMiddleware(fastify, prisma);

  const { secret: sessionSecret, salt: sessionSalt } = assertSessionEnv();
  await fastify.register(secureSession, {
    secret: sessionSecret,
    salt: Buffer.from(sessionSalt, 'hex'),
    cookie: {
      path: '/',
      httpOnly: true,
      secure: NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: Number(process.env['SESSION_MAX_AGE']) || DEFAULT_SESSION_MAX_AGE,
    },
  });

  await fastify.register(csrfProtection, {
    sessionPlugin: '@fastify/secure-session',
  });
  addSecurityHeadersHook(fastify);
}

/**
 * HTTP metrics hooks plus the /metrics endpoint (issue #178).
 *
 * Registered at the ROOT context so every child context inherits them on ready();
 * the placement here is for readability, not for hook scoping.
 */
async function registerObservability(fastify: FastifyInstance): Promise<void> {
  await fastify.register(metricsRoutes);
  fastify.addHook('onRequest', metricsOnRequest);
  fastify.addHook('onResponse', metricsOnResponse);
}

/**
 * Admin auth routes and the global rate limit.
 *
 * Rate limiting is skipped under NODE_ENV=test because `fastify.inject()` bypasses
 * the hook entirely, so it would only add cost to every test without exercising
 * anything.
 */
async function registerAdminAndRateLimit(fastify: FastifyInstance): Promise<void> {
  await fastify.register(adminAuthRoutes);
  if (NODE_ENV === 'test') return;

  await fastify.register(rateLimit, {
    max: 100,
    timeWindow: '1 minute',
    errorResponseBuilder: (_request, context) => ({
      statusCode: 429,
      error: 'Too Many Requests',
      message: `Rate limit exceeded, retry in ${Math.ceil(context.ttl / 1000)} seconds`,
    }),
  });
}

/**
 * Schedule the daily 2:00 AM audit-log cleanup.
 *
 * Every run is tracked in `activeTasks` for its whole duration -- including while it
 * is being awaited -- so shutdown can wait for a cleanup that is mid-flight instead
 * of disconnecting Prisma underneath it.
 */
function scheduleAuditCleanup(
  auditCleanup: AuditCleanupService,
  activeTasks: Set<Promise<unknown>>
): ReturnType<typeof cron.schedule> {
  const task = cron.schedule('0 2 * * *', async () => {
    const cleanupRun = auditCleanup.cleanupOldLogs(90).catch((err: unknown) => {
      error('Audit cleanup cron job failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    activeTasks.add(cleanupRun);
    try {
      await cleanupRun;
    } finally {
      activeTasks.delete(cleanupRun);
    }
  });
  info('Audit cleanup cron scheduled (daily at 2:00 AM)');
  return task;
}

/**
 * Schedule the hourly sweep that reminds, then closes, stalled interviews (#232).
 *
 * Hourly rather than per-minute on purpose: the idle threshold defaults to ONE HOUR,
 * so a tighter interval would just re-scan the same quiet interviews 59 times for no
 * new decision — and every nudge it did send needs `nudgeCount` persisted, which is a
 * write against the row it just scanned.
 *
 * Same task-tracking as the audit cleanup: a sweep in flight must be awaited during
 * shutdown rather than having Prisma disconnected underneath it.
 */
/**
 * Deliver a timeout nudge through the normal DingTalk sender (#232).
 *
 * A zero success count is logged rather than thrown: the sweep has already recorded
 * `nudgeCount`, so a failed delivery counts against the cap on purpose — otherwise a
 * broken credential would resend the same nudge every hour until the interview ended.
 */
async function sendTimeoutNudge(userId: string, content: string): Promise<void> {
  const result = await messageSender.sendTextMessage([userId], content);
  if (result.successCount === 0) {
    warn('Timeout nudge could not be delivered', { userId, errors: result.errors });
  }
}

/** Question count from a template's stored content JSON, or 0 when it is unusable. */
function questionsInContent(content: string): number {
  try {
    const parsed = JSON.parse(content) as { questions?: unknown };
    return Array.isArray(parsed.questions) ? parsed.questions.length : 0;
  } catch {
    return 0;
  }
}

/**
 * How many questions the interview's template has, for the progress copy (#232).
 *
 * Returns 0 when the template is gone or unparseable, and `nudgeMessage` degrades to
 * the progress-free wording rather than printing "第 1/0 题".
 */
async function totalQuestionsOf(
  prisma: PrismaClient,
  templateId: string | undefined
): Promise<number> {
  if (!templateId) return 0;
  try {
    const template = await new TemplateRepository(prisma).findById(templateId);
    return template ? questionsInContent(template.content) : 0;
  } catch (err) {
    warn('Could not read template question count for the timeout nudge', {
      templateId,
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

function scheduleTimeoutSweep(
  timeoutService: InterviewTimeoutService,
  activeTasks: Set<Promise<unknown>>
): ReturnType<typeof cron.schedule> {
  const task = cron.schedule('0 * * * *', async () => {
    const sweepRun = timeoutService.sweep().catch((err: unknown) => {
      error('Interview timeout sweep failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    activeTasks.add(sweepRun);
    try {
      await sweepRun;
    } finally {
      activeTasks.delete(sweepRun);
    }
  });
  info('Interview timeout sweep scheduled (hourly)');
  return task;
}

/**
 * Register the background jobs and return their handles.
 *
 * Extracted from `buildApp` (65 lines, Gate 4 `long-function`). The handles are
 * RETURNED rather than pushed into a caller array so the composition root stays
 * a sequence of statements and the cleanup set cannot accidentally be populated
 * by something other than a successfully scheduled job.
 *
 * `activeAuditCleanups` is threaded through because both jobs are tracked in the
 * same in-flight set the shutdown path drains — a sweep still running when
 * SIGTERM arrives must be awaited, or it writes to a closed connection.
 */
function registerScheduledJobs(
  applicationPrisma: PrismaClient,
  activeAuditCleanups: Set<Promise<unknown>>
): Array<ReturnType<typeof cron.schedule>> {
  const auditCleanup = new AuditCleanupService(applicationPrisma);
  const timeoutService = new InterviewTimeoutService({
    repo: new InterviewStateRepository(applicationPrisma),
    send: (userId, content) => sendTimeoutNudge(userId, content),
    totalQuestions: (templateId) => totalQuestionsOf(applicationPrisma, templateId),
  });
  return [
    scheduleAuditCleanup(auditCleanup, activeAuditCleanups),
    scheduleTimeoutSweep(timeoutService, activeAuditCleanups),
  ];
}

/**
 * The resources `buildApp` creates and must hand to the shutdown path.
 *
 * One mutable object rather than five locals: the cleanup factory is built
 * BEFORE the application exists, so its closers have to read the current values
 * at shutdown rather than capture the `undefined`s present at construction. That
 * subtlety was implicit in the closure over five separate `let`s; naming the box
 * makes it explicit.
 */
function createOwnedResources() {
  return {
    prisma: undefined as PrismaClient | undefined,
    activeAuditCleanups: new Set<Promise<unknown>>(),
    activeMessageHandlers: new Set<Promise<unknown>>(),
    cronTasks: [] as Array<ReturnType<typeof cron.schedule>>,
    stream: undefined as DingTalkStreamClient | undefined,
  };
}

type OwnedResources = ReturnType<typeof createOwnedResources>;

/** Adapt the owned-resource box to the shape `createApplicationCleanup` takes. */
function createCleanupFor(owned: OwnedResources) {
  return createApplicationCleanup({
    activeTasks: owned.activeAuditCleanups,
    disconnect: async () => {
      if (owned.prisma) await owned.prisma.$disconnect();
    },
    getScheduledTasks: () => owned.cronTasks,
    getStream: () => owned.stream,
    messageTasks: owned.activeMessageHandlers,
  });
}

export async function buildApp(options: BuildAppOptions = {}) {
  const fastify = (options.fastifyFactory ?? createFastify)({
    logger: createLoggerConfig(NODE_ENV === 'production'),
  });
  // Mutable box handed to the cleanup factory: it is created before the app
  // exists, so the closers read the CURRENT prisma/stream/cron values at
  // shutdown time rather than the undefined values present at construction.
  const owned = createOwnedResources();
  fastify.addHook('onClose', createCleanupFor(owned));

  try {
    registerBodyParsers(fastify);
    await registerViewPlugins(fastify);

    const applicationPrisma = (options.prismaFactory ?? createPrismaClient)();
    owned.prisma = applicationPrisma;
    const deps = buildRouteDeps(applicationPrisma);

    await registerSecurityPlugins(fastify, applicationPrisma);
    await registerObservability(fastify);
    await registerAdminAndRateLimit(fastify);

    owned.cronTasks.push(...registerScheduledJobs(applicationPrisma, owned.activeAuditCleanups));

    await registerApiRoutes(fastify, deps, createVerifyApiKey(applicationPrisma));

    return {
      fastify,
      prisma: applicationPrisma,
      lifecycle: {
        activeMessageHandlers: owned.activeMessageHandlers,
        ownStream: (stream: DingTalkStreamClient) => {
          owned.stream = stream;
        },
      },
    };
  } catch (constructionError) {
    return closePreservingPrimaryError(fastify, constructionError, (cleanupError) => {
      error('Application construction cleanup failed', {
        error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      });
    });
  }
}

export { startApplication } from './server-lifecycle.js';

type BuildAppResult = Awaited<ReturnType<typeof buildApp>>;

async function fetchStalledInterviews(prisma: PrismaClient) {
  return prisma.interview.findMany({
    where: { status: { in: ['ACTIVE', 'PROCESSING'] } },
    include: { messages: { orderBy: { createdAt: 'desc' }, take: 1 } },
  });
}

type StalledInterview = Awaited<ReturnType<typeof fetchStalledInterviews>>[number];

function isDingTalkConfigured(): boolean {
  // Same resolver as the clients, so a deployment configured with
  // DINGTALK_APP_KEY/APP_SECRET (#204) is not classified as unconfigured here
  // and silently skipped for both startup resend and the Stream connection.
  const { appKey, appSecret } = dingTalkCredentialsFromEnv();
  return !!(appKey && appSecret && process.env['DINGTALK_AGENT_ID']);
}

/**
 * Should this interview's last assistant message be re-sent on startup?
 *
 * Issue #234: the old check was `status ∈ {ACTIVE, PROCESSING}` and nothing else,
 * so every restart re-sent to every in-progress interview — measured on a real
 * v1.11.21 → v1.19.3 upgrade, two interviewees were disturbed by one deploy,
 * and the same would happen on every container rebuild. The function is now a
 * named predicate so the decision can be tested without a database, and so the
 * three reasons NOT to re-send are visible in one place.
 *
 * Exported for the regression test: a wrong default here is an outbound message
 * to a real person, which is not something to verify by reading.
 */
export function shouldResendOnStartup(iv: StalledInterview): boolean {
  const lastMsg = iv.messages[0];
  // Nothing to re-send, or the conversation is waiting on the USER (the last
  // turn was theirs) — re-sending an assistant message that does not exist at
  // the tail would be inventing one.
  if (!lastMsg || lastMsg.role !== 'assistant') {
    return false;
  }
  // Delivery is positively known: DingTalk accepted this message. Re-sending
  // would duplicate a reply the user already has, which is the exact harm in
  // #234. `delivered === true` only ever comes from an observed send result.
  if (lastMsg.delivered === true) {
    return false;
  }
  // `delivered === false` (the send failed) and `delivered == null` (unknown:
  // rows written before the column existed, or the outcome could not be
  // recorded) both reach here. Unknown is treated as "worth re-sending", the
  // conservative direction — a duplicate is recoverable, a lost reply is not.
  return true;
}

function resendLastAssistantMessage(sender: DingTalkMessageSender, iv: StalledInterview): void {
  const lastMsg = iv.messages[0];
  if (!lastMsg || lastMsg.role !== 'assistant') {
    return;
  }
  info('Resending unsent message on startup', {
    interviewId: iv.id,
    userId: iv.userId,
    // Which of the two reasons (failed vs unknown) selected this interview —
    // without it, a future report of "still re-sending" cannot be triaged.
    deliveryKnownFailed: lastMsg.delivered === false,
  });
  sender.sendTextMessage([iv.userId], lastMsg.content).catch((e: unknown) => {
    error('Failed to resend on startup', {
      interviewId: iv.id,
      error: e instanceof Error ? e.message : String(e),
    });
  });
}

async function resendUnsentMessages(prisma: PrismaClient): Promise<void> {
  const sender = new DingTalkMessageSender();
  const stalledInterviews = await fetchStalledInterviews(prisma);
  // Filter first, then send: the sweep is "for each interview that still needs
  // it", which reads as one selection rather than a loop with a `continue`.
  // Keeps this function at CCN 1 — Gate 3's ratchet rejected the earlier
  // for/if version at CCN 3 against a recorded baseline of 2, and a baseline is
  // a debt ledger, not a knob to turn up.
  const needing = stalledInterviews.filter(shouldResendOnStartup);
  for (const iv of needing) {
    resendLastAssistantMessage(sender, iv);
  }
  // One line per startup that says how many interviews were actually touched.
  // Before #234 there was no aggregate at all, so "the bot messaged people on
  // restart" was only visible as individual per-interview log lines.
  info('Startup resend sweep complete', {
    candidates: stalledInterviews.length,
    resent: needing.length,
  });
}

function wireDingTalkStream(lifecycle: BuildAppResult['lifecycle'], prisma: PrismaClient): void {
  const client = DingTalkStreamClient.fromEnv();
  lifecycle.ownStream(client);

  client.on('connected', () => {
    info('DingTalk Stream connected');
  });

  client.on('message', (message: unknown) => {
    info('Received DingTalk message', {
      topic: (message as StreamMessage)?.headers?.topic,
      messageId: (message as StreamMessage)?.headers?.messageId,
    });
    const messageRun = processStreamMessage(message as StreamMessage, prisma)
      .catch((err: unknown) => {
        const errMsg = err instanceof Error ? err.message : String(err);
        error('Failed to process message', { error: errMsg });
      })
      .finally(() => {
        lifecycle.activeMessageHandlers.delete(messageRun);
      });
    lifecycle.activeMessageHandlers.add(messageRun);
  });

  client.on('error', (err: unknown) => {
    const errMsg = err instanceof Error ? err.message : String(err);
    error('DingTalk Stream error', { error: errMsg });
  });

  client.on('disconnected', () => {
    info('DingTalk Stream disconnected');
  });

  client.connect().catch((err: unknown) => {
    warn('DingTalk Stream connection failed, server continues without it', {
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

export async function runPostListenStartup({
  fastify: app,
  lifecycle,
  prisma,
}: Awaited<ReturnType<typeof buildApp>>): Promise<void> {
  // Issue #218: the configuration a deployment needs to actually work is
  // reported once here, at error level, instead of only inside a /health JSON
  // body. Issue #214: a bcrypt hash mangled by compose's env_file interpolation
  // is named explicitly.
  logStartupConfigSummary();
  checkAdminPasswordHash();

  const dingTalkConfigured = isDingTalkConfigured();
  const resendDisabled = ['1', 'true', 'yes'].includes(
    (process.env['DISABLE_STARTUP_RESEND'] || '').toLowerCase()
  );

  // Startup resend is an outbound side effect on real users (production incident
  // lesson, issue #171): it requires full credentials and honors an explicit opt-out.
  if (resendDisabled) {
    info('Startup message resend disabled via DISABLE_STARTUP_RESEND');
  } else if (!dingTalkConfigured) {
    warn('Skipping startup message resend: DingTalk credentials not configured');
  } else {
    await resendUnsentMessages(prisma);
  }

  if (dingTalkConfigured) {
    wireDingTalkStream(lifecycle, prisma);
  } else {
    info('DingTalk Stream mode not configured, skipping WebSocket connection');
  }

  registerSignalHandlers({
    app,
    exit: (exitCode) => process.exit(exitCode),
    log: {
      error: (shutdownError) => app.log.error(shutdownError),
      info,
    },
    target: process,
  });
}

function buildListenOptions(): { port: number; host: string } {
  return {
    port: Number(process.env['PORT']) || 3001,
    host: process.env['HOST'] || '0.0.0.0',
  };
}

export async function startServer(): Promise<ReturnType<typeof Fastify>> {
  info('dialog-survey starting', { version: getAppVersion() });
  const dbOk = await checkDatabaseConnection();
  if (!dbOk) {
    throw new Error('Database connection check failed');
  }

  try {
    return await startApplication({
      build: buildApp,
      listenOptions: buildListenOptions(),
      onCleanupError: (cleanupError) => {
        error('Server startup cleanup failed', {
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      },
      postListen: runPostListenStartup,
    });
  } catch (startupError) {
    error('Server startup failed', {
      error: startupError instanceof Error ? startupError.message : String(startupError),
    });
    throw startupError;
  }
}

// Self-start guard (issues #187 / #194). startServer() runs when THIS module is
// the process entry point:
//   1. direct invocation (`node dist/src/server.js`, `tsx src/server.ts`) —
//      argv[1] resolves to this file;
//   2. PM2 fork mode with this file as the script — argv[1] is PM2's
//      ProcessContainerFork.js, so the URL check alone never fires and the
//      process would exit 0 without ever listening: the "online but dead" trap
//      of #187. PM2 exposes the forked script as `pm_exec_path`; the supported
//      entry dist/src/server-entry.js starts unconditionally and is excluded
//      here, so the supported path never double-starts.
const normalizedArg = normalize(process.argv[1]);
const pmScriptName = process.env['pm_exec_path'] ? basename(process.env['pm_exec_path']) : '';
const isProcessEntryPoint =
  import.meta.url === pathToFileURL(normalizedArg).href || pmScriptName === 'server.js';
if (isProcessEntryPoint) {
  if (pmScriptName === 'server.js') {
    // The safety net fired — surface it so operators notice they are on the
    // legacy entry instead of the supported server-entry.js (review finding).
    warn(
      'Booted via the legacy dist/src/server.js entry (PM2 fork safety net). Prefer dist/src/server-entry.js — see issues #186/#187/#194.'
    );
  }
  startServer().catch(() => {
    process.exitCode = 1;
  });
}
