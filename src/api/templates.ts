import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { TemplateRepository } from '../repositories/template.repository.js';
import type { TemplateDimensionService } from '../services/template-dimension.service.js';
import { TemplateStatus } from '../utils/prisma-client.js';

/** The fields `PUT /api/templates/:id` accepts. */
interface TemplateUpdateInput {
  name?: string | null | undefined;
  description?: string | null | undefined;
  content?: unknown;
  status?: string | null | undefined;
}

/**
 * The update payload, containing only the keys the caller actually sent.
 *
 * `null` is treated as "leave alone" rather than "clear": this endpoint is also
 * driven by a partial-update client, and a status toggle that omits the description
 * must not erase it. Clearing goes through the dedicated form, not a null here.
 */
function templateUpdateData(input: TemplateUpdateInput): Record<string, unknown> {
  return {
    ...(input.name != null ? { name: input.name } : {}),
    ...(input.description != null ? { description: input.description } : {}),
    ...(input.content != null ? { content: input.content as Record<string, unknown> } : {}),
    ...(input.status != null ? { status: input.status as TemplateStatus } : {}),
  };
}

export interface TemplateRoutesOptions {
  templateRepo: TemplateRepository;
  templateDimensionService: TemplateDimensionService;
}

/** Helper to format template response object (avoids duplication) */
function formatTemplateResponse(template: {
  id: string;
  name: string;
  description: string | null;
  content: string;
  version: number;
  status: TemplateStatus;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: template.id,
    name: template.name,
    description: template.description,
    content: JSON.parse(template.content),
    version: template.version,
    status: template.status,
    createdAt: template.createdAt,
    updatedAt: template.updatedAt,
  };
}

const createTemplateSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  content: z.object({}).passthrough(),
});

const updateTemplateSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  content: z.object({}).passthrough().optional(),
  status: z.enum(['DRAFT', 'PUBLISHED', 'ARCHIVED']).optional(),
});

/** POST + GET /api/templates — create and list templates */
function registerTemplateCollectionRoutes(
  fastify: FastifyInstance,
  deps: TemplateRoutesOptions
): void {
  const { templateRepo } = deps;
  fastify.post('/api/templates', async (request, _reply) => {
    const input = createTemplateSchema.parse(request.body);
    const template = await templateRepo.create({
      name: input.name,
      ...(input.description != null ? { description: input.description } : {}),
      content: input.content as Record<string, unknown>,
    });
    return formatTemplateResponse(template);
  });

  fastify.get('/api/templates', async (_request, _reply) => {
    const templates = await templateRepo.findAll();
    return templates.map((t) => formatTemplateResponse(t));
  });
}

/** GET /api/templates/:id, PUT /api/templates/:id, DELETE /api/templates/:id */
function registerTemplateItemRoutes(fastify: FastifyInstance, deps: TemplateRoutesOptions): void {
  const { templateRepo } = deps;
  fastify.get('/api/templates/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const template = await templateRepo.findById(id);
    if (!template) {
      return reply.status(404).send({ error: 'Template not found' });
    }
    return reply.send(formatTemplateResponse(template));
  });

  fastify.put('/api/templates/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const input = updateTemplateSchema.parse(request.body);

    const existing = await templateRepo.findById(id);
    if (!existing) {
      return reply.status(404).send({ error: 'Template not found' });
    }

    const template = await templateRepo.update(id, templateUpdateData(input));

    return reply.send(formatTemplateResponse(template));
  });

  fastify.delete('/api/templates/:id', async (request, reply) => {
    const { id } = request.params as { id: string };

    const existing = await templateRepo.findById(id);
    if (!existing) {
      return reply.status(404).send({ error: 'Template not found' });
    }

    await templateRepo.delete(id);
    return { success: true };
  });
}

/** PUT /api/templates/:id/dimensions — update a template's dimensions */
function registerTemplateDimensionRoutes(
  fastify: FastifyInstance,
  deps: TemplateRoutesOptions
): void {
  const { templateDimensionService } = deps;
  fastify.put('/api/templates/:id/dimensions', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as {
      dimensions?: Array<{ id: string; label: string; keywords?: string[] }>;
    };

    if (!body.dimensions) {
      return reply.status(400).send({ error: 'dimensions field is required' });
    }

    try {
      const template = await templateDimensionService.updateTemplateDimensions(id, body.dimensions);
      return {
        id: template.id,
        name: template.name,
        dimensions: template.dimensions,
        updatedAt: template.updatedAt,
      };
    } catch (e) {
      if (e instanceof z.ZodError) {
        return reply.status(400).send({ error: 'Invalid dimensions', message: e.message });
      }
      throw e;
    }
  });
}

/** POST /api/templates/:id/publish and /archive — status toggles */
function registerTemplateStatusRoutes(fastify: FastifyInstance, deps: TemplateRoutesOptions): void {
  const { templateRepo } = deps;
  fastify.post('/api/templates/:id/publish', async (request, reply) => {
    const { id } = request.params as { id: string };

    const existing = await templateRepo.findById(id);
    if (!existing) {
      return reply.status(404).send({ error: 'Template not found' });
    }

    const template = await templateRepo.update(id, {
      status: TemplateStatus.PUBLISHED,
    });
    return {
      id: template.id,
      name: template.name,
      status: template.status,
    };
  });

  fastify.post('/api/templates/:id/archive', async (request, reply) => {
    const { id } = request.params as { id: string };

    const existing = await templateRepo.findById(id);
    if (!existing) {
      return reply.status(404).send({ error: 'Template not found' });
    }

    const template = await templateRepo.update(id, {
      status: TemplateStatus.ARCHIVED,
    });
    return {
      id: template.id,
      name: template.name,
      status: template.status,
    };
  });
}

/** GET + POST /api/templates/:id/version — read and increment versions */
function registerTemplateVersionRoutes(
  fastify: FastifyInstance,
  deps: TemplateRoutesOptions
): void {
  const { templateRepo } = deps;
  fastify.get('/api/templates/:id/version', async (request, reply) => {
    const { id } = request.params as { id: string };

    const template = await templateRepo.findById(id);
    if (!template) {
      return reply.status(404).send({ error: 'Template not found' });
    }

    return {
      id: template.id,
      version: template.version,
    };
  });

  fastify.post('/api/templates/:id/version', async (request, reply) => {
    const { id } = request.params as { id: string };

    const existing = await templateRepo.findById(id);
    if (!existing) {
      return reply.status(404).send({ error: 'Template not found' });
    }

    const template = await templateRepo.incrementVersion(id);
    return {
      id: template.id,
      version: template.version,
    };
  });
}

/** GET /api/templates/export and /export/:id — portable template exports */
function registerTemplateExportRoutes(fastify: FastifyInstance, deps: TemplateRoutesOptions): void {
  const { templateRepo } = deps;
  fastify.get('/api/templates/export', async (_request, _reply) => {
    const templates = await templateRepo.findAll();
    return templates.map((t) => {
      // Export omits the surrogate id so exports stay portable across databases.
      const { id: _id, ...rest } = formatTemplateResponse(t);
      return rest;
    });
  });

  fastify.get('/api/templates/export/:id', async (request, reply) => {
    const { id } = request.params as { id: string };

    const template = await templateRepo.findById(id);
    if (!template) {
      return reply.status(404).send({ error: 'Template not found' });
    }

    return {
      name: template.name,
      description: template.description,
      content: JSON.parse(template.content),
      version: template.version,
      status: template.status,
    };
  });
}

/** POST /api/templates/import — create a template from an inline payload */
function registerTemplateImportRoute(fastify: FastifyInstance, deps: TemplateRoutesOptions): void {
  const { templateRepo } = deps;
  fastify.post('/api/templates/import', async (request, reply) => {
    const body = request.body as {
      name: string;
      description?: string;
      content: Record<string, unknown>;
    };

    if (!body.name || !body.content) {
      return reply.status(400).send({ error: 'name and content are required' });
    }

    const template = await templateRepo.create({
      name: body.name,
      ...(body.description != null ? { description: body.description } : {}),
      content: body.content,
    });

    return {
      id: template.id,
      name: template.name,
      status: template.status,
    };
  });
}

export async function templateRoutes(fastify: FastifyInstance, opts: TemplateRoutesOptions) {
  const { templateRepo, templateDimensionService } = opts;
  const deps: TemplateRoutesOptions = { templateRepo, templateDimensionService };

  registerTemplateCollectionRoutes(fastify, deps);
  registerTemplateItemRoutes(fastify, deps);
  registerTemplateDimensionRoutes(fastify, deps);
  registerTemplateStatusRoutes(fastify, deps);
  registerTemplateVersionRoutes(fastify, deps);
  registerTemplateExportRoutes(fastify, deps);
  registerTemplateImportRoute(fastify, deps);
}
