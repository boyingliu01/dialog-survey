import { type PrismaClient, type Template, TemplateStatus } from '../utils/prisma-client.js';
import {
  assertTemplatePublishableContent,
  templateContentObject,
} from '../utils/template-publish-validator.js';
import {
  type TemplateUsageRepository,
  createTemplateUsageRepository,
} from './template-usage.repository.js';

/**
 * The columns `update()` is allowed to write.
 *
 * A whitelist rather than "whatever the caller passed", because one call site
 * casts its argument to `Record<string, unknown>`: without this, any stray key on
 * that object would reach Prisma and either throw or write a column the caller
 * never meant to touch. `updatedBy` and `version` are set separately.
 */
const UPDATABLE_FIELDS = new Set(['name', 'description', 'content', 'status']);

/**
 * Copy one supplied field onto the Prisma update payload.
 *
 * `content` is stored as a JSON string, so it cannot simply be spread through.
 * Any other allowed key is passed as-is; anything else is ignored.
 */
function assignField(updateData: Record<string, unknown>, key: string, value: unknown): void {
  if (!UPDATABLE_FIELDS.has(key)) return;
  updateData[key] = key === 'content' ? JSON.stringify(value) : value;
}

export class TemplateRepository {
  private readonly prisma: PrismaClient;
  /** Read/report queries over templates, plans and interviews. */
  readonly usage: TemplateUsageRepository;

  constructor(prisma: PrismaClient) {
    if (!prisma) {
      throw new Error('PrismaClient is required for TemplateRepository');
    }
    this.prisma = prisma;
    this.usage = createTemplateUsageRepository(prisma);
  }

  /** Build Prisma update data object from partial template data (DRY) */
  private _buildUpdateData(
    data: Partial<{
      name: string;
      content: Record<string, unknown>;
      description: string;
      status: TemplateStatus;
    }>,
    options?: { incrementVersion?: boolean }
  ): Parameters<typeof this.prisma.template.update>[0]['data'] {
    const updateData: Parameters<typeof this.prisma.template.update>[0]['data'] = {};
    // Only fields the caller actually supplied are written, so a partial update
    // never blanks a column by omission. `??` is wrong here: an empty string is
    // a supplied value that must still be rejected, hence `if (value)`.
    for (const [key, value] of Object.entries(data)) {
      if (value) assignField(updateData, key, value);
    }
    if (options?.incrementVersion) updateData.version = { increment: 1 };
    updateData.updatedBy = 'admin';
    return updateData;
  }

  async create(data: {
    name: string;
    content: Record<string, unknown>;
    description?: string;
  }): Promise<Template> {
    return this.prisma.template.create({
      data: {
        name: data.name,
        ...(data.description != null ? { description: data.description } : {}),
        content: JSON.stringify(data.content),
        version: 1,
        status: TemplateStatus.DRAFT,
        createdBy: 'admin',
        updatedBy: 'admin',
      },
    });
  }

  async findAll(): Promise<Template[]> {
    return this.prisma.template.findMany({
      orderBy: { createdAt: 'desc' },
    });
  }

  async findById(id: string): Promise<Template | null> {
    return this.prisma.template.findUnique({
      where: { id },
    });
  }

  async update(
    id: string,
    data: Partial<{
      name: string;
      content: Record<string, unknown>;
      description: string;
      status: TemplateStatus;
    }>
  ): Promise<Template> {
    await this.validateExistingWrite(id, data);
    const updateData = this._buildUpdateData(data);

    return this.prisma.template.update({
      where: { id },
      data: updateData,
    });
  }

  async delete(id: string): Promise<boolean> {
    await this.prisma.template.delete({
      where: { id },
    });
    return true;
  }

  async findByStatus(status: TemplateStatus): Promise<Template[]> {
    return this.prisma.template.findMany({
      where: { status },
      orderBy: { createdAt: 'desc' },
    });
  }

  async incrementVersion(id: string): Promise<Template> {
    const template = await this.findById(id);
    if (!template) throw new Error('Template not found');

    return this.prisma.template.update({
      where: { id },
      data: { version: { increment: 1 } },
    });
  }

  async getVersion(id: string): Promise<{ id: string; version: number } | null> {
    const template = await this.findById(id);
    if (!template) return null;
    return { id: template.id, version: template.version };
  }

  async getVersionHistory(
    id: string
  ): Promise<Array<{ id: string; version: number; createdAt: Date }>> {
    const template = await this.findById(id);
    if (!template) throw new Error('Template not found');

    return [
      {
        id: template.id,
        version: template.version,
        createdAt: template.createdAt,
      },
    ];
  }

  async updateWithVersion(
    id: string,
    expectedVersion: number,
    data: Partial<{
      name: string;
      content: Record<string, unknown>;
      description: string;
      status?: string;
    }>
  ): Promise<Template> {
    await this.validateExistingWrite(id, data);
    const updateData = this._buildUpdateData(data as Record<string, unknown>, {
      incrementVersion: true,
    });

    return this.prisma.template.update({
      where: { id, version: expectedVersion },
      data: updateData,
    });
  }

  async publish(id: string): Promise<Template> {
    await this.validateExistingWrite(id, { status: TemplateStatus.PUBLISHED });
    return this.prisma.template.update({
      where: { id },
      data: { status: TemplateStatus.PUBLISHED, updatedAt: new Date() },
    });
  }

  private async validateExistingWrite(
    id: string,
    data: { content?: Record<string, unknown>; status?: string }
  ): Promise<void> {
    const existing = await this.findById(id);
    if (existing) this.assertWriteAllowed(existing, data);
  }

  private assertWriteAllowed(
    existing: Template,
    data: { content?: Record<string, unknown>; status?: string }
  ): void {
    const nextStatus = data.status ?? existing.status;
    if (nextStatus !== TemplateStatus.PUBLISHED) return;
    const nextContent = data.content ?? templateContentObject(existing.content);
    assertTemplatePublishableContent(nextContent);
  }

  async deleteAndVerify(id: string): Promise<boolean> {
    await this.prisma.template.delete({ where: { id } });
    const verify = await this.prisma.template.findUnique({ where: { id } });
    return verify === null;
  }
}
