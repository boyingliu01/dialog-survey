import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import fastifyFormbody from '@fastify/formbody';
import fastifyMultipart from '@fastify/multipart';
import fastifyView from '@fastify/view';
import Fastify, { type FastifyInstance } from 'fastify';
import nunjucks from 'nunjucks';
import { addSecurityHeadersHook } from '../../src/server-build-helpers.js';
import type { PrismaClient } from '../../src/utils/prisma-client.js';

import { adminTemplatesRoutes } from '../../src/api/admin-templates.js';
import { analysisRoutes } from '../../src/api/analysis.js';
import { healthRoutes } from '../../src/api/health.js';
import { interviewPlanRoutes } from '../../src/api/plans.js';
import { templateRoutes } from '../../src/api/templates.js';
import { DingTalkStreamClient } from '../../src/integrations/dingtalk/stream-client.js';
import { tokenManager } from '../../src/integrations/dingtalk/token-manager.js';
import { DatabaseHealthRepository } from '../../src/repositories/database-health.repository.js';
import { InterviewPlanRepository } from '../../src/repositories/interview-plan.repository.js';
import { InterviewRepository } from '../../src/repositories/interview.repository.js';
import { TemplateRepository } from '../../src/repositories/template.repository.js';
import { AnalysisService } from '../../src/services/analysis.service.js';
import { AnalyticsService } from '../../src/services/analytics.service.js';
import { ExportService } from '../../src/services/export.service.js';
import { InterviewPlanService } from '../../src/services/interview-plan.service.js';
import { TemplateDimensionService } from '../../src/services/template-dimension.service.js';
import { renderMarkdown } from '../../src/utils/markdown.js';
import { middleware, apiKey as secApiKey } from '../../src/utils/security.js';
import { registerTestAdminAuth } from './admin-auth.js';
import { TestDatabase } from './test-db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export interface TestServer {
  app: FastifyInstance;
  prisma: PrismaClient;
  testDb: TestDatabase;
  teardown: () => Promise<void>;
}

/**
 * Create a test server with real database connection
 * - Uses test database (not production)
 * - Skips external services (DingTalk Stream, cron jobs)
 * - Provides same routes as production server
 */
export async function createTestServer(): Promise<TestServer> {
  process.env['NODE_ENV'] = 'test';

  const testDb = new TestDatabase();
  await testDb.setup();

  const prisma = testDb.getPrisma();

  const fastify = Fastify({
    logger: false, // Disable logging in tests for cleaner output
  });

  await registerTestAdminAuth(fastify);

  // Security: limit content-type parsing
  fastify.addContentTypeParser(
    ['application/xml', 'text/xml', 'text/csv'],
    { parseAs: 'string' },
    (_req, _body, done) => {
      done(null, '');
    }
  );

  await fastify.register(cors, {
    origin: true,
  });

  await fastify.register(fastifyFormbody);

  await fastify.register(fastifyMultipart, {
    limits: { fileSize: 1 * 1024 * 1024, parts: 1 },
  });

  const viewsDir = resolve(__dirname, '..', '..', 'src', 'views');

  const customNunjucks = {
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

  await fastify.register(fastifyView, {
    engine: { nunjucks: customNunjucks as unknown as typeof nunjucks },
    templates: viewsDir,
    options: {
      autoescape: true,
      noCache: true,
    },
  });

  // Create repositories and services with test prisma
  const templateRepo = new TemplateRepository(prisma);
  const streamClient = DingTalkStreamClient.fromEnv();
  const interviewPlanService = new InterviewPlanService(
    prisma,
    undefined,
    streamClient,
    tokenManager
  );
  const interviewRepo = new InterviewRepository(prisma);
  const interviewPlanRepo = new InterviewPlanRepository(prisma);
  const databaseHealth = new DatabaseHealthRepository(prisma);
  const templateDimensionService = new TemplateDimensionService(prisma);
  const analysisService = new AnalysisService(prisma);
  const analyticsService = new AnalyticsService(prisma);
  const exportService = new ExportService(prisma);

  await middleware.securityMiddleware(fastify, prisma);

  // Skip rate limiting in tests (fastify.inject() bypasses it anyway)

  // Security headers from the PRODUCTION hook, not a copied string: the old copy
  // here could never disagree with production (the reason #125's unsafe-eval
  // regression went unnoticed for five months, see tests/csp-header.test.ts).
  addSecurityHeadersHook(fastify);

  // Skip cron jobs in tests

  const verifyApiKey = secApiKey.createVerifyApiKey(prisma);

  await fastify.register(healthRoutes, { databaseHealth });

  await fastify.register(async (api) => {
    api.addHook('preHandler', verifyApiKey);
    await api.register(interviewPlanRoutes, { interviewPlanService, interviewPlanRepo });
    await api.register(templateRoutes, { templateRepo, templateDimensionService });
    await api.register(analysisRoutes, { analysisService });
  });

  await fastify.register(adminTemplatesRoutes, {
    templateRepo,
    interviewPlanService,
    interviewRepo,
    analysisService,
    analyticsService,
    exportService,
    interviewPlanRepo,
    templateDimensionService,
  });

  // Skip DingTalk Stream connection in tests

  return {
    app: fastify,
    prisma,
    testDb,
    teardown: async () => {
      await fastify.close();
      await testDb.teardown();
    },
  };
}
