import { buildConsentSnapshotFromJson, validateConsentSnapshot } from '../utils/consent-policy.js';
import { error, info } from '../utils/logger.js';
import type { PrismaClient } from '../utils/prisma-client.js';
import {
  type ProcessMutex,
  type UserLockRegistry,
  sharedRetentionMutex,
  sharedUserLock,
} from '../utils/user-lock.js';
import { GeneratedArtifactService } from './artifact-registry.service.js';

export interface RetentionCleanupResult {
  deletedInterviews: number;
  deletedFiles: number;
  failed: number;
}

interface InterviewCandidate {
  id: string;
  userId: string;
  status: string;
  templateId: string;
  consentSnapshot: unknown;
  withdrawnAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function activeStatus(status: string): boolean {
  return status !== 'WITHDRAWN';
}

/**
 * Daily retention cleanup: all statuses, snapshot-validated days, linked
 * AuditLog deletion in the same expired-interview transaction, then artifact
 * sweep. Serialized by the process-local retention mutex.
 */
export class RetentionCleanupService {
  private readonly artifacts: GeneratedArtifactService;
  private readonly userLock: UserLockRegistry;
  private readonly mutex: ProcessMutex;

  constructor(
    private readonly prisma: PrismaClient,
    artifacts?: GeneratedArtifactService,
    userLock: UserLockRegistry = sharedUserLock,
    mutex: ProcessMutex = sharedRetentionMutex
  ) {
    this.artifacts = artifacts ?? new GeneratedArtifactService(prisma);
    this.userLock = userLock;
    this.mutex = mutex;
  }

  async cleanupExpired(now: Date = new Date()): Promise<RetentionCleanupResult> {
    return this.mutex.runExclusive(() => this.runCleanup(now));
  }

  private async runCleanup(now: Date): Promise<RetentionCleanupResult> {
    const result: RetentionCleanupResult = { deletedInterviews: 0, deletedFiles: 0, failed: 0 };
    await this.adoptLegacy(result);
    const templates = await this.loadTemplates();
    const candidates = await this.prisma.interview.findMany({
      select: {
        id: true,
        userId: true,
        status: true,
        templateId: true,
        consentSnapshot: true,
        withdrawnAt: true,
        completedAt: true,
        createdAt: true,
      },
    });
    for (const candidate of candidates) {
      await this.processCandidate(candidate, templates, now, result);
    }
    await this.sweepArtifacts(now, result);
    info('Retention cleanup finished', { ...result });
    return result;
  }

  private async adoptLegacy(result: RetentionCleanupResult): Promise<void> {
    try {
      const adopted = await this.artifacts.adoptLegacyArtifacts();
      result.failed += adopted.failed;
    } catch (err) {
      error('Legacy artifact adoption failed', { error: errorMessage(err) });
      result.failed++;
    }
  }

  private async sweepArtifacts(now: Date, result: RetentionCleanupResult): Promise<void> {
    try {
      const swept = await this.artifacts.sweepAllArtifacts(now, this.userLock);
      result.deletedFiles += swept.deletedFiles;
      result.failed += swept.failed;
    } catch (err) {
      error('Artifact sweep failed', { error: errorMessage(err) });
      result.failed++;
    }
  }

  private async loadTemplates(): Promise<Map<string, string>> {
    const rows = await this.prisma.template.findMany({ select: { id: true, content: true } });
    const map = new Map<string, string>();
    for (const row of rows) map.set(row.id, row.content);
    return map;
  }

  private resolveDays(
    candidate: InterviewCandidate,
    templateContent: string | undefined
  ): { ok: true; days: number } | { ok: false } {
    if (candidate.consentSnapshot === null || candidate.consentSnapshot === undefined) {
      return { ok: true, days: buildConsentSnapshotFromJson(templateContent).retentionDays };
    }
    const checked = validateConsentSnapshot(candidate.consentSnapshot);
    if (!checked.ok) return { ok: false };
    return { ok: true, days: checked.snapshot.retentionDays };
  }

  private referenceTime(candidate: InterviewCandidate): Date {
    return candidate.withdrawnAt ?? candidate.completedAt ?? candidate.createdAt;
  }

  private isExpired(candidate: InterviewCandidate, days: number, now: Date): boolean {
    return now.getTime() - this.referenceTime(candidate).getTime() >= days * DAY_MS;
  }

  private async processCandidate(
    candidate: InterviewCandidate,
    templates: Map<string, string>,
    now: Date,
    result: RetentionCleanupResult
  ): Promise<void> {
    const days = this.resolveDays(candidate, templates.get(candidate.templateId));
    if (!days.ok) {
      error('Invalid consentSnapshot, retention cleanup skipped row', {
        interviewId: candidate.id,
      });
      result.failed++;
      return;
    }
    if (!this.isExpired(candidate, days.days, now)) return;
    if (!activeStatus(candidate.status)) {
      await this.deleteExpiredRow(candidate.id, result);
      return;
    }
    await this.processActiveExpired(candidate, templates, now, result);
  }

  private async processActiveExpired(
    candidate: InterviewCandidate,
    templates: Map<string, string>,
    now: Date,
    result: RetentionCleanupResult
  ): Promise<void> {
    try {
      await this.userLock.run(candidate.userId, async () => {
        const fresh = await this.reloadCandidate(candidate.id);
        if (!fresh) return;
        const test = this.recheckExpired(fresh, templates, now);
        if (test === 'delete') await this.deleteExpiredRow(fresh.id, result);
        else if (test === 'failed') result.failed++;
      });
    } catch (err) {
      error('Retention interview cleanup failed', {
        interviewId: candidate.id,
        error: errorMessage(err),
      });
      result.failed++;
    }
  }

  private async reloadCandidate(interviewId: string): Promise<InterviewCandidate | null> {
    const row = await this.prisma.interview.findUnique({
      where: { id: interviewId },
      select: {
        id: true,
        userId: true,
        status: true,
        templateId: true,
        consentSnapshot: true,
        withdrawnAt: true,
        completedAt: true,
        createdAt: true,
      },
    });
    return row;
  }

  private recheckExpired(
    fresh: InterviewCandidate,
    templates: Map<string, string>,
    now: Date
  ): 'delete' | 'skip' | 'failed' {
    if (fresh.status === 'WITHDRAWN') return 'delete';
    const days = this.resolveDays(fresh, templates.get(fresh.templateId));
    if (!days.ok) {
      error('Invalid consentSnapshot, retention cleanup skipped row', { interviewId: fresh.id });
      return 'failed';
    }
    return this.isExpired(fresh, days.days, now) ? 'delete' : 'skip';
  }

  private async deleteExpiredRow(
    interviewId: string,
    result: RetentionCleanupResult
  ): Promise<void> {
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.message.deleteMany({ where: { interviewId } });
        await tx.response.deleteMany({ where: { interviewId } });
        await tx.analysisReport.deleteMany({ where: { interviewId } });
        await tx.analysisFailure.deleteMany({ where: { interviewId } });
        await tx.auditLog.deleteMany({
          where: { entityType: 'Interview', entityId: interviewId },
        });
        await tx.interview.deleteMany({ where: { id: interviewId } });
      });
      result.deletedInterviews++;
    } catch (err) {
      error('Retention interview transaction failed, rolled back', {
        interviewId,
        error: errorMessage(err),
      });
      result.failed++;
    }
  }
}
