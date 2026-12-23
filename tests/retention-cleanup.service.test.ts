import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GeneratedArtifactService } from '../src/services/artifact-registry.service.js';
import { RetentionCleanupService } from '../src/services/retention-cleanup.service.js';
import { ReportsDirectory } from '../src/utils/artifact-storage.js';
import type { PrismaClient } from '../src/utils/prisma-client.js';
import { ProcessMutex, UserLockRegistry } from '../src/utils/user-lock.js';
import { getSharedTestPrisma } from './helpers/create-test-prisma.js';

let prisma: PrismaClient;
let dir: string;
let storage: ReportsDirectory;
let artifacts: GeneratedArtifactService;
let templateId: string;

beforeAll(async () => {
  prisma = await getSharedTestPrisma();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1b-retention-unit-'));
  fs.chmodSync(dir, 0o700);
  storage = new ReportsDirectory(dir);
  artifacts = new GeneratedArtifactService(prisma, storage);
  const template = await prisma.template.create({
    data: { name: 'retention-test', content: '{}', status: 'PUBLISHED' },
  });
  templateId = template.id;
});

afterAll(async () => {
  storage.close();
  fs.rmSync(dir, { recursive: true, force: true });
  await prisma.$disconnect();
});

describe('M1b retention cleanup service', () => {
  it('skips rows with a malformed non-null snapshot, retains them, and continues', async () => {
    const interviewId = randomUUID();
    await prisma.interview.create({
      data: {
        id: interviewId,
        userId: `retention-${randomUUID()}`,
        templateId,
        status: 'ACTIVE',
        consentSnapshot: { text: 'broken' },
        createdAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
      },
    });
    const service = new RetentionCleanupService(
      prisma,
      artifacts,
      new UserLockRegistry(),
      new ProcessMutex()
    );
    const result = await service.cleanupExpired(new Date());
    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(await prisma.interview.findUnique({ where: { id: interviewId } })).not.toBeNull();
  });
});
