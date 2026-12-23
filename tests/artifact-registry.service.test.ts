import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GeneratedArtifactService } from '../src/services/artifact-registry.service.js';
import { ReportsDirectory } from '../src/utils/artifact-storage.js';
import type { PrismaClient } from '../src/utils/prisma-client.js';
import { getSharedTestPrisma } from './helpers/create-test-prisma.js';

let prisma: PrismaClient;
let dir: string;
let storage: ReportsDirectory;
let service: GeneratedArtifactService;
let templateId: string;

beforeAll(async () => {
  prisma = await getSharedTestPrisma();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1b-registry-'));
  fs.chmodSync(dir, 0o700);
  storage = new ReportsDirectory(dir);
  service = new GeneratedArtifactService(prisma, storage);
  const template = await prisma.template.create({
    data: { name: 'artifact-test', content: '{}', status: 'PUBLISHED' },
  });
  templateId = template.id;
});

afterAll(async () => {
  storage.close();
  fs.rmSync(dir, { recursive: true, force: true });
  await prisma.$disconnect();
});

describe('M1b artifact registry service', () => {
  it('writes a registered artifact and removes both row and file on cleanup', async () => {
    const interview = await prisma.interview.create({
      data: {
        id: randomUUID(),
        userId: `artifact-${randomUUID()}`,
        templateId,
        status: 'ACTIVE',
      },
    });
    const written = await service.writeArtifact({
      interviewId: interview.id,
      kind: 'report_md',
      ext: 'md',
      content: 'report content',
    });
    expect(written.fileName).toMatch(/^[0-9a-f-]{36}\.md$/);
    expect(fs.readFileSync(written.path, 'utf8')).toBe('report content');
    const row = await prisma.generatedArtifact.findUnique({ where: { id: written.id } });
    expect(row?.fileName).toBe(written.fileName);
    const cleaned = await service.cleanupArtifactsForInterview(interview.id);
    expect(cleaned).toEqual({ cleaned: 1, failed: 0 });
    expect(fs.existsSync(written.path)).toBe(false);
    expect(await prisma.generatedArtifact.count({ where: { interviewId: interview.id } })).toBe(0);
  });
});
