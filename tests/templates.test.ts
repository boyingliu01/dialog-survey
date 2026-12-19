import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { templateRoutes } from '../src/api/templates.js';
import type { TemplateRepository } from '../src/repositories/template.repository.js';
import type { TemplateDimensionService } from '../src/services/template-dimension.service.js';

/**
 * Regression guard for the route-registration decomposition in
 * `src/api/templates.ts`. `templateRoutes` now delegates to private helpers;
 * dropping one helper call would silently remove an endpoint. Registration
 * itself needs no live repository, so this stays a fast unit-level check.
 */
describe('templateRoutes registration', () => {
  it('registers every template API route after decomposition', async () => {
    const app = Fastify({ logger: false });
    const registered: string[] = [];
    app.addHook('onRoute', (route) => {
      const method = Array.isArray(route.method) ? route.method[0] : route.method;
      registered.push(`${method} ${route.url}`);
    });

    await templateRoutes(app, {
      templateRepo: {} as unknown as TemplateRepository,
      templateDimensionService: {} as unknown as TemplateDimensionService,
    });
    await app.ready();

    // Fastify auto-adds HEAD for each GET; drop those and compare as a set so
    // registration order (which is not a contract) does not affect the guard.
    const actual = registered.filter((r) => !r.startsWith('HEAD ')).sort();
    expect(actual).toEqual(
      [
        'POST /api/templates',
        'GET /api/templates',
        'GET /api/templates/:id',
        'PUT /api/templates/:id',
        'PUT /api/templates/:id/dimensions',
        'DELETE /api/templates/:id',
        'POST /api/templates/:id/publish',
        'POST /api/templates/:id/archive',
        'GET /api/templates/:id/version',
        'POST /api/templates/:id/version',
        'GET /api/templates/export',
        'GET /api/templates/export/:id',
        'POST /api/templates/import',
      ].sort()
    );

    await app.close();
  });
});
