// @no-test-required: the app FACTORY is exercised through buildApp by
// tests/static-assets.test.ts (real HTTP requests against a real Fastify
// instance) and by every e2e suite through tests/e2e/helpers/e2e-server.ts.
// A src/server.test.ts would restate what those already prove.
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
import type Fastify from 'fastify';
import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import type nunjucks from 'nunjucks';
import type { PrismaClient } from './utils/prisma-client.js';
import { createPrismaClient } from './utils/prisma-factory.js';

// Load .env for DEFAULTS only. Process-injected environment variables
// (PM2 env_production/env_staging, container env, systemd EnvironmentFile, CI)
// MUST win over values in .env, so .env never overrides keys that already
// exist. The previous `override: true` silently discarded PM2-injected
// PORT/NODE_ENV and secrets, making the documented staging/second-instance
// deployment impossible (issue #192).
dotenv.config({ override: false });
import type cron from 'node-cron';
import { adminTemplatesRoutes } from './api/admin-templates.js';
import { analysisRoutes } from './api/analysis.js';
import { healthRoutes } from './api/health.js';
import { interviewPlanRoutes, isAdministrativePlanMutation } from './api/plans.js';
import { templateRoutes } from './api/templates.js';
import { DEFAULT_SESSION_MAX_AGE } from './config/constants.js';
import { dingTalkCredentialsFromEnv } from './integrations/dingtalk/client.js';
import { DingTalkMessageSender } from './integrations/dingtalk/message-sender.js';
import { DingTalkStreamClient } from './integrations/dingtalk/stream-client.js';
import { tokenManager } from './integrations/dingtalk/token-manager.js';
import { DatabaseHealthRepository } from './repositories/database-health.repository.js';
import { InterviewPlanRepository } from './repositories/interview-plan.repository.js';
import { InterviewStateRepository } from './repositories/interview-state.repository.js';
import { InterviewRepository } from './repositories/interview.repository.js';
import { TemplateRepository } from './repositories/template.repository.js';
import { adminAuthRoutes } from './routes/admin-auth.js';
import {
  addSecurityHeadersHook,
  assertSessionEnv,
  checkAdminPasswordHash,
  createFastify,
  createLoggerConfig,
  createNunjucksEngine,
  registerBodyParsers,
  registerObservability,
} from './server-build-helpers.js';
import {
  closePreservingPrimaryError,
  createApplicationCleanup,
  registerSignalHandlers,
  startApplication,
} from './server-lifecycle.js';
import {
  scheduleAuditCleanup,
  scheduleRetentionCleanup,
  scheduleTimeoutSweep,
  sendTimeoutNudge,
  totalQuestionsOf,
} from './server-task-helpers.js';
import { AnalysisService } from './services/analysis.service.js';
import { AnalyticsService } from './services/analytics.service.js';
import { AuditCleanupService } from './services/audit-cleanup.service.js';
import { ExportService } from './services/export.service.js';
import { InterviewPlanService } from './services/interview-plan.service.js';
import { InterviewTimeoutService } from './services/interview-timeout.service.js';
import { RetentionCleanupService } from './services/retention-cleanup.service.js';
import { logStartupConfigSummary } from './services/startup-config-check.js';
import { type StreamMessage, processStreamMessage } from './services/stream-message.service.js';
import { TemplateDimensionService } from './services/template-dimension.service.js';
import { getAppVersion } from './utils/app-version.js';
import { error, info, warn } from './utils/logger.js';
import { resolveAssetRoots } from './utils/path-resolver.js';
import { apiKey, middleware } from './utils/security.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DB_CHECK_TIMEOUT_MS = 5000;
const NODE_ENV = process.env['NODE_ENV'] || 'development';

type BuildAppOptions = {
  readonly fastifyFactory?: (options: FastifyServerOptions) => FastifyInstance;
  readonly prismaFactory?: () => PrismaClient;
};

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
  verifyApiKey: ReturnType<typeof apiKey.createVerifyApiKey>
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
  await middleware.securityMiddleware(fastify, prisma);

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
 * Admin auth routes and the global rate limit.
 *
 * Rate limiting is skipped under NODE_ENV=test because `fastify.inject()` bypasses
 * the hook entirely, so it would only add cost to every test without exercising
 * anything.
 */
export async function registerAdminAndRateLimit(fastify: FastifyInstance): Promise<void> {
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
    scheduleRetentionCleanup(new RetentionCleanupService(applicationPrisma), activeAuditCleanups),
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
  // Mutable box handed to the cleanup factory: it is created before the app is
  // fully wired, and the factory closes over the box rather than over five
  // separate locals that could drift out of sync.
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

    await registerApiRoutes(fastify, deps, apiKey.createVerifyApiKey(applicationPrisma));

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

export function isDingTalkConfigured(): boolean {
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
 * v1.11.21 → v1.19.3 upgrade, two interviewees were disturbed by one deploy, and
 * the same would happen on every container rebuild. The decision is now a named
 * predicate so it can be tested without a database, and so the reasons NOT to
 * re-send are visible in one place.
 *
 * Exported for the regression test: a wrong default here is an outbound message
 * to a real person, which is not something to verify by reading.
 */
export function shouldResendOnStartup(iv: StalledInterview): boolean {
  const lastMsg = iv.messages[0];
  // Nothing to re-send, or the conversation is waiting on the USER — re-sending
  // an assistant message that does not exist at the tail would be inventing one.
  if (!lastMsg || lastMsg.role !== 'assistant') {
    return false;
  }
  // Delivery is positively known: DingTalk accepted this message. Re-sending
  // would duplicate a reply the user already has, which is the exact harm in #234.
  if (lastMsg.delivered === true) {
    return false;
  }
  // `delivered === false` (the send failed) and `delivered == null` (unknown:
  // rows written before the column existed, or the outcome could not be recorded)
  // both reach here. Unknown is treated as "worth re-sending", the conservative
  // direction — a duplicate is recoverable, a lost reply is not.
  return true;
}

/**
 * A resend arrives through the work-notification channel, where it is
 * indistinguishable from a fresh bot turn unless it says so. Mark it as a
 * recovery reminder and quote the original, so the interviewee knows the
 * interview restarted and can answer that last question (issue #234).
 */
export function buildRestartReminder(lastMessage: string): string {
  return `【访谈已重启】上次最后一条消息是：\n${lastMessage}\n\n如果您还没回答，请直接回复这条消息继续访谈；如果已经回答过，忽略即可。`;
}

export function resendLastAssistantMessage(
  sender: DingTalkMessageSender,
  iv: StalledInterview
): void {
  const lastMsg = iv.messages[0];
  if (!lastMsg || lastMsg.role !== 'assistant') {
    return;
  }
  info('Resending unsent message on startup', {
    interviewId: iv.id,
    userId: iv.userId,
    // Which of the two reasons (failed vs unknown) selected this interview —
    // without it, a report of "still re-sending" cannot be triaged.
    deliveryKnownFailed: lastMsg.delivered === false,
  });
  sender.sendTextMessage([iv.userId], buildRestartReminder(lastMsg.content)).catch((e: unknown) => {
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

  client.events.on('connected', () => {
    info('DingTalk Stream connected');
  });

  client.events.on('message', (message: unknown) => {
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

  client.events.on('error', (err: unknown) => {
    const errMsg = err instanceof Error ? err.message : String(err);
    error('DingTalk Stream error', { error: errMsg });
  });

  client.events.on('disconnected', () => {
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

export function buildListenOptions(): { port: number; host: string } {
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
