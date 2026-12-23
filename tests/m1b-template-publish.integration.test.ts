import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { TemplateRepository } from '../src/repositories/template.repository.js';
import type { PrismaClient } from '../src/utils/prisma-client.js';
import { TemplatePublishValidationError } from '../src/utils/template-publish-validator.js';
import { getSharedTestPrisma } from './helpers/create-test-prisma.js';

let prisma: PrismaClient;

afterAll(async () => {
  await prisma.$disconnect();
});

describe('M1b template PUBLISHED invariant (PGlite)', () => {
  it('validates every PUBLISHED-setting/keeping write, preserves data on rejection, and allows archive of legacy rows', async () => {
    prisma = await getSharedTestPrisma();
    const repo = new TemplateRepository(prisma);
    const invalid = await repo.create({
      name: 'invalid-draft',
      content: { questions: ['q'], consent: { text: '' }, retention: { days: 30 } },
    });
    await expect(repo.update(invalid.id, { status: 'PUBLISHED' })).rejects.toBeInstanceOf(
      TemplatePublishValidationError
    );
    const afterReject = await prisma.template.findUniqueOrThrow({ where: { id: invalid.id } });
    expect(afterReject.status).toBe('DRAFT');
    expect(JSON.parse(afterReject.content)).toEqual({
      questions: ['q'],
      consent: { text: '' },
      retention: { days: 30 },
    });

    const valid = await repo.create({
      name: 'valid-draft',
      content: {
        questions: ['q'],
        consent: { text: '同意文本', version: 'v1' },
        retention: { days: 30, withdrawalPolicy: 'anonymize', contact: '联系人' },
      },
    });
    const published = await repo.update(valid.id, { status: 'PUBLISHED' });
    expect(published.status).toBe('PUBLISHED');
    const renamed = await repo.update(valid.id, { name: 'renamed-published' });
    expect(renamed.name).toBe('renamed-published');

    const legacyId = randomUUID();
    await prisma.template.create({
      data: {
        id: legacyId,
        name: 'legacy',
        content: JSON.stringify({ questions: ['q'] }),
        status: 'PUBLISHED',
      },
    });
    await expect(repo.update(legacyId, { name: 'legacy-rename' })).rejects.toBeInstanceOf(
      TemplatePublishValidationError
    );
    const archived = await repo.update(legacyId, { status: 'ARCHIVED' });
    expect(archived.status).toBe('ARCHIVED');
  });
});
