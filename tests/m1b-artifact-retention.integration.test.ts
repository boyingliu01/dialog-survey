import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InterviewStateRepository } from '../src/repositories/interview-state.repository.js';
import { GeneratedArtifactService } from '../src/services/artifact-registry.service.js';
import { RetentionCleanupService } from '../src/services/retention-cleanup.service.js';
import { ReportsDirectory } from '../src/utils/artifact-storage.js';
import { buildConsentSnapshot } from '../src/utils/consent-policy.js';
import type { PrismaClient } from '../src/utils/prisma-client.js';
import { ProcessMutex, UserLockRegistry } from '../src/utils/user-lock.js';
import { getSharedTestPrisma } from './helpers/create-test-prisma.js';

let prisma: PrismaClient;
let templateId: string;
let reportsDir: string;
let storage: ReportsDirectory;
let artifacts: GeneratedArtifactService;

const SNAPSHOT_30 = {
  text: '同意说明文本',
  version: 'v1',
  retentionDays: 30,
  withdrawalPolicy: 'delete',
  contact: '联系人',
};

const TEMPLATE_CONTENT = JSON.stringify({
  invitationPrompt: '邀请',
  questions: ['问题'],
  consent: { text: '同意说明文本', version: 'v1' },
  retention: { days: 30, withdrawalPolicy: 'delete', contact: '联系人' },
});

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

beforeAll(async () => {
  prisma = await getSharedTestPrisma();
  reportsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1b-retention-'));
  fs.chmodSync(reportsDir, 0o700);
  storage = new ReportsDirectory(reportsDir);
  artifacts = new GeneratedArtifactService(prisma, storage);
  const template = await prisma.template.create({
    data: { name: 'T', content: TEMPLATE_CONTENT, status: 'PUBLISHED' },
  });
  templateId = template.id;
});

afterAll(async () => {
  storage.close();
  fs.rmSync(reportsDir, { recursive: true, force: true });
  await prisma.$disconnect();
});

describe('M1b artifacts and retention cleanup (PGlite)', () => {
  it('writes registered artifacts and removes withdrawn/expired interview files with rows', async () => {
    const oldActive = randomUUID();
    await prisma.interview.create({
      data: {
        id: oldActive,
        userId: 'old-a',
        templateId,
        status: 'AWAITING_CONSENT',
        consentSnapshot: SNAPSHOT_30,
        consentVersion: 'v1',
        createdAt: daysAgo(40),
      },
    });
    const written = await artifacts.writeArtifact({
      interviewId: oldActive,
      kind: 'report_md',
      ext: 'md',
      content: '报告',
    });
    expect(fs.readFileSync(written.path, 'utf8')).toBe('报告');
    const row = await prisma.generatedArtifact.findUnique({ where: { id: written.id } });
    expect(row?.fileName).toBe(written.fileName);

    const withdrawn = randomUUID();
    await prisma.interview.create({
      data: {
        id: withdrawn,
        userId: 'anon:v1:old-token',
        templateId,
        status: 'WITHDRAWN',
        consentSnapshot: SNAPSHOT_30,
        consentVersion: 'v1',
        withdrawnAt: daysAgo(40),
        createdAt: daysAgo(60),
      },
    });
    const auditKeep = await prisma.auditLog.create({
      data: {
        action: 'INTERVIEW_WITHDRAWN',
        entityType: 'Interview',
        entityId: oldActive,
        expiresAt: new Date(Date.now() + 1000),
      },
    });
    const unrelated = await prisma.auditLog.create({
      data: { action: 'OTHER', entityType: 'Other', entityId: oldActive },
    });
    const invalid = randomUUID();
    await prisma.interview.create({
      data: {
        id: invalid,
        userId: 'bad-snapshot',
        templateId,
        status: 'ACTIVE',
        consentSnapshot: { text: 'broken' },
        createdAt: daysAgo(40),
      },
    });
    const active = randomUUID();
    await prisma.interview.create({
      data: {
        id: active,
        userId: 'active-keep',
        templateId,
        status: 'ACTIVE',
        consentSnapshot: { ...SNAPSHOT_30, retentionDays: 100 },
        createdAt: daysAgo(10),
      },
    });
    const legacy = randomUUID();
    await prisma.interview.create({
      data: {
        id: legacy,
        userId: 'legacy-null',
        templateId,
        status: 'COMPLETED',
        completedAt: daysAgo(40),
        createdAt: daysAgo(50),
      },
    });
    await prisma.message.create({
      data: { interviewId: oldActive, role: 'assistant', content: '首题' },
    });

    const service = new RetentionCleanupService(
      prisma,
      artifacts,
      new UserLockRegistry(),
      new ProcessMutex()
    );
    const result = await service.cleanupExpired(new Date());

    expect(result.deletedInterviews).toBeGreaterThanOrEqual(3);
    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(await prisma.interview.findUnique({ where: { id: oldActive } })).toBeNull();
    expect(await prisma.interview.findUnique({ where: { id: withdrawn } })).toBeNull();
    expect(await prisma.interview.findUnique({ where: { id: legacy } })).toBeNull();
    expect(await prisma.interview.findUnique({ where: { id: active } })).not.toBeNull();
    expect(await prisma.interview.findUnique({ where: { id: invalid } })).not.toBeNull();
    expect(await prisma.message.count({ where: { interviewId: oldActive } })).toBe(0);
    expect(await prisma.auditLog.findUnique({ where: { id: auditKeep.id } })).toBeNull();
    expect(await prisma.auditLog.findUnique({ where: { id: unrelated.id } })).not.toBeNull();
    expect(await prisma.generatedArtifact.findUnique({ where: { id: written.id } })).toBeNull();
    expect(fs.existsSync(written.path)).toBe(false);
  });

  it('repository enforces consent state, frozen snapshot, withdrawal/anonymize and audit lifecycle', async () => {
    const repo = new InterviewStateRepository(prisma);
    const userId = `consent-${randomUUID()}`;
    const created = await repo.createInterviewWithSnapshot(userId, templateId);
    expect(created.snapshot).toEqual(buildConsentSnapshot(JSON.parse(TEMPLATE_CONTENT)));
    const row = await repo.findAwaitingConsentInterview(userId);
    expect(row?.id).toBe(created.interviewId);
    expect(row?.consentSnapshot).toEqual(created.snapshot);
    const capture = await repo.getTemplateCapture(templateId);
    const grant = await repo.completeConsentGrant({
      interviewId: created.interviewId,
      templateId,
      templateCapture: capture,
      snapshotVersion: created.snapshot.version,
      question: '第一题',
      now: new Date(),
    });
    const active = await prisma.interview.findUnique({ where: { id: created.interviewId } });
    expect(active?.status).toBe('ACTIVE');
    expect(active?.consentAt).not.toBeNull();
    expect(active?.consentVersion).toBe(created.snapshot.version);
    const message = await prisma.message.findUnique({ where: { id: grant.messageId } });
    expect(message?.role).toBe('assistant');
    expect(
      await prisma.auditLog.count({
        where: {
          entityType: 'Interview',
          entityId: created.interviewId,
          action: 'CONSENT_GRANTED',
        },
      })
    ).toBe(1);

    const request = await repo.setWithdrawalRequest;
    expect(typeof request).toBe('function');
    const target = await repo.findWithdrawalTarget(userId);
    expect(target?.id).toBe(created.interviewId);
    const targetId = target?.id ?? '';
    await repo.setWithdrawalRequest(userId, targetId, new Date());
    expect((await repo.findPendingWithdrawal(userId))?.id).toBe(targetId);
    await repo.confirmWithdrawal(targetId, 'anonymize', 'anon:v1:token-test', new Date());
    const withdrawn = await prisma.interview.findUnique({ where: { id: targetId } });
    expect(withdrawn?.status).toBe('WITHDRAWN');
    expect(withdrawn?.userId).toBe('anon:v1:token-test');
    expect(withdrawn?.consentSnapshot).toEqual(created.snapshot);
    expect(withdrawn?.consentAt).not.toBeNull();
    expect(await prisma.message.count({ where: { interviewId: targetId } })).toBe(0);
    expect(
      await prisma.auditLog.count({
        where: { entityType: 'Interview', entityId: targetId, action: 'INTERVIEW_WITHDRAWN' },
      })
    ).toBe(1);
    expect(
      await prisma.auditLog.count({
        where: { entityType: 'Interview', entityId: targetId, action: 'CONSENT_GRANTED' },
      })
    ).toBe(1);

    const declineUser = `decline-${randomUUID()}`;
    const declined = await repo.createInterviewWithSnapshot(declineUser, templateId);
    expect(await repo.declineConsent(declined.interviewId)).toBe(true);
    const cancelled = await prisma.interview.findUnique({ where: { id: declined.interviewId } });
    expect(cancelled?.status).toBe('CANCELLED');
    expect(cancelled?.consentVersion).toBeNull();
    expect(cancelled?.consentSnapshot).toEqual(declined.snapshot);
  });
});
