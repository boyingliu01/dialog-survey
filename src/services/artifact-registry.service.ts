import { randomUUID } from 'node:crypto';
import {
  ArtifactWriteError,
  ReportsDirectory,
  validateArtifactFileName,
} from '../utils/artifact-storage.js';
import { error, info } from '../utils/logger.js';
import type { PrismaClient } from '../utils/prisma-client.js';
import type { UserLockRegistry } from '../utils/user-lock.js';

export interface ArtifactWriteInput {
  interviewId: string;
  kind: string;
  ext: string;
  content: string | Buffer;
}

export interface ArtifactWriteResult {
  id: string;
  fileName: string;
  path: string;
}

export interface ArtifactSweepResult {
  deletedFiles: number;
  failed: number;
}

export interface ArtifactCleanupResult {
  cleaned: number;
  failed: number;
}

interface ArtifactRow {
  id: string;
  interviewId: string;
  fileName: string;
  kind: string;
  createdAt: Date;
}

const LEGACY_ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const LEGACY_MD_RE = new RegExp(`^(${LEGACY_ID})_\\d{13}\\.md$`);
const LEGACY_PDF_RE = new RegExp(`^interview-(${LEGACY_ID})\\.pdf$`);
const LEGACY_XLSX_RE = new RegExp(`^interview-(${LEGACY_ID})\\.xlsx$`);
const EXT_RE = /^(?:md|pdf|xlsx)$/;
const STALE_ROW_MS = 60 * 60 * 1000;

function uniqueConflict(err: unknown): boolean {
  return Boolean(
    err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'P2002'
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function legacyInterviewId(fileName: string): string | null {
  for (const pattern of [LEGACY_MD_RE, LEGACY_PDF_RE, LEGACY_XLSX_RE]) {
    const match = pattern.exec(fileName);
    if (match) return match[1];
  }
  return null;
}

function interviewStateOf(raw: unknown): { id: string; status: string; userId: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as { id?: unknown; status?: unknown; userId?: unknown };
  const fields = [value.id, value.status, value.userId];
  if (!fields.every((field): field is string => typeof field === 'string')) return null;
  return { id: value.id as string, status: value.status as string, userId: value.userId as string };
}

/**
 * Registry and storage owner for system-generated report/export files.
 * Rows are written ahead of files; a failure with no remaining owned file
 * removes the just-created row, otherwise the row is retained for cleanup.
 */
export class GeneratedArtifactService {
  readonly storage: ReportsDirectory;

  constructor(
    private readonly prisma: PrismaClient,
    storage?: ReportsDirectory
  ) {
    this.storage = storage ?? new ReportsDirectory();
  }

  async writeArtifact(input: ArtifactWriteInput): Promise<ArtifactWriteResult> {
    if (!EXT_RE.test(input.ext)) throw new Error(`Unsupported artifact extension: ${input.ext}`);
    const id = randomUUID();
    const fileName = `${id}.${input.ext}`;
    await this.prisma.generatedArtifact.create({
      data: { id, interviewId: input.interviewId, fileName, kind: input.kind },
    });
    try {
      const path = this.storage.writeFinalExclusive(fileName, input.content);
      return { id, fileName, path };
    } catch (err) {
      await this.reconcileWriteFailure(id, fileName, err);
      throw err;
    }
  }

  private async reconcileWriteFailure(id: string, fileName: string, err: unknown): Promise<void> {
    const retain = err instanceof ArtifactWriteError ? err.retainRow : true;
    error('Artifact write failed', { fileName, retainRow: retain, error: errorMessage(err) });
    if (retain) return;
    try {
      await this.prisma.generatedArtifact.deleteMany({ where: { id } });
    } catch (dbErr) {
      error('Artifact row cleanup failed', { id, error: errorMessage(dbErr) });
    }
  }

  async cleanupArtifactsForInterview(interviewId: string): Promise<ArtifactCleanupResult> {
    const rows = await this.prisma.generatedArtifact.findMany({ where: { interviewId } });
    const result: ArtifactCleanupResult = { cleaned: 0, failed: 0 };
    for (const row of rows) {
      if (await this.deleteOwnedRow(row)) result.cleaned++;
      else result.failed++;
    }
    return result;
  }

  private async deleteOwnedRow(row: ArtifactRow): Promise<boolean> {
    try {
      validateArtifactFileName(row.fileName);
      this.storage.removeArtifactAndTemp(row.fileName);
      await this.prisma.generatedArtifact.deleteMany({ where: { id: row.id } });
      return true;
    } catch (err) {
      error('Artifact cleanup failed, retaining row', {
        artifactId: row.id,
        fileName: row.fileName,
        error: errorMessage(err),
      });
      return false;
    }
  }

  async adoptLegacyArtifacts(): Promise<{ adopted: number; failed: number }> {
    let names: string[];
    try {
      names = this.storage.listNames();
    } catch (err) {
      error('Legacy artifact scan failed', { error: errorMessage(err) });
      return { adopted: 0, failed: 1 };
    }
    const outcomes = await this.adoptLegacyNames(names);
    const adopted = outcomes.filter((o) => o === 'adopted').length;
    const failed = outcomes.filter((o) => o === 'failed').length;
    if (adopted > 0) info('Legacy artifacts adopted', { adopted });
    return { adopted, failed };
  }

  private async adoptLegacyNames(
    names: string[]
  ): Promise<Array<'adopted' | 'skipped' | 'failed'>> {
    const outcomes: Array<'adopted' | 'skipped' | 'failed'> = [];
    for (const name of names) {
      const interviewId = legacyInterviewId(name);
      if (interviewId) outcomes.push(await this.adoptLegacyFile(name, interviewId));
    }
    return outcomes;
  }

  private async adoptLegacyFile(
    name: string,
    interviewId: string
  ): Promise<'adopted' | 'skipped' | 'failed'> {
    const state = this.legacyFileState(name);
    if (state === 'error') return 'failed';
    if (state === 'skip') return 'skipped';
    return this.registerLegacyFile(name, interviewId);
  }

  private legacyFileState(name: string): 'file' | 'skip' | 'error' {
    try {
      const stat = this.storage.lstatOrNull(name);
      return stat?.isFile() && !stat.isSymbolicLink() ? 'file' : 'skip';
    } catch (err) {
      error('Legacy artifact stat failed', { fileName: name, error: errorMessage(err) });
      return 'error';
    }
  }

  private async registerLegacyFile(
    name: string,
    interviewId: string
  ): Promise<'adopted' | 'skipped' | 'failed'> {
    const id = randomUUID();
    try {
      await this.prisma.generatedArtifact.create({
        data: { id, interviewId, fileName: name, kind: 'legacy_adopted' },
      });
    } catch (err) {
      return this.legacyRegistrationFailure(err, name);
    }
    return this.verifyAdoptedExists(id, name);
  }

  private legacyRegistrationFailure(err: unknown, name: string): 'skipped' | 'failed' {
    if (uniqueConflict(err)) return 'skipped';
    error('Legacy artifact registration failed', { fileName: name, error: errorMessage(err) });
    return 'failed';
  }

  private async verifyAdoptedExists(
    id: string,
    fileName: string
  ): Promise<'adopted' | 'skipped' | 'failed'> {
    try {
      const after = this.storage.lstatOrNull(fileName);
      if (after?.isFile() && !after.isSymbolicLink()) return 'adopted';
      await this.prisma.generatedArtifact.deleteMany({ where: { id } });
      return 'skipped';
    } catch (err) {
      error('Legacy artifact post-insert verification failed', {
        fileName,
        error: errorMessage(err),
      });
      return 'failed';
    }
  }

  async sweepAllArtifacts(now: Date, userLock?: UserLockRegistry): Promise<ArtifactSweepResult> {
    const rows = await this.prisma.generatedArtifact.findMany();
    const result: ArtifactSweepResult = { deletedFiles: 0, failed: 0 };
    for (const row of rows) {
      await this.sweepOneRow(row, now, userLock, result);
    }
    return result;
  }

  private async sweepOneRow(
    row: ArtifactRow,
    now: Date,
    userLock: UserLockRegistry | undefined,
    result: ArtifactSweepResult
  ): Promise<void> {
    try {
      await this.sweepRowUnsafe(row, now, userLock, result);
    } catch (err) {
      error('Artifact sweep failed, retaining row', {
        artifactId: row.id,
        error: errorMessage(err),
      });
      result.failed++;
    }
  }

  private async loadInterviewState(
    interviewId: string
  ): Promise<{ id: string; status: string; userId: string } | null> {
    const raw = await this.prisma.interview.findUnique({
      where: { id: interviewId },
      select: { id: true, status: true, userId: true },
    });
    return interviewStateOf(raw);
  }

  private async finishDeletedRow(row: ArtifactRow, result: ArtifactSweepResult): Promise<void> {
    if (await this.deleteOwnedRow(row)) result.deletedFiles++;
    else result.failed++;
  }

  private async sweepRowUnsafe(
    row: ArtifactRow,
    now: Date,
    userLock: UserLockRegistry | undefined,
    result: ArtifactSweepResult
  ): Promise<void> {
    const interview = await this.loadInterviewState(row.interviewId);
    if (!interview || interview.status === 'WITHDRAWN') {
      await this.finishDeletedRow(row, result);
      return;
    }
    if (!userLock) {
      await this.sweepExistingRowLocked(row, now, result);
      return;
    }
    await userLock.run(interview.userId, async () => {
      await this.sweepExistingRowLocked(row, now, result);
    });
  }

  private async sweepExistingRowLocked(
    row: ArtifactRow,
    now: Date,
    result: ArtifactSweepResult
  ): Promise<void> {
    const fresh = await this.loadInterviewState(row.interviewId);
    if (!fresh || fresh.status === 'WITHDRAWN') {
      await this.finishDeletedRow(row, result);
      return;
    }
    await this.sweepActiveRow(row, now, result);
  }

  private async sweepActiveRow(
    row: ArtifactRow,
    now: Date,
    result: ArtifactSweepResult
  ): Promise<void> {
    try {
      validateArtifactFileName(row.fileName);
      this.storage.unlinkIfPresent(`${row.fileName}.tmp`);
      const finalPresent = this.storage.isPresent(row.fileName);
      const tmpPresent = this.storage.isPresent(`${row.fileName}.tmp`);
      const stale = row.createdAt.getTime() <= now.getTime() - STALE_ROW_MS;
      if (!finalPresent && !tmpPresent && stale) {
        await this.prisma.generatedArtifact.deleteMany({ where: { id: row.id } });
        result.deletedFiles++;
      }
    } catch (err) {
      error('Active artifact sweep failed, retaining row', {
        artifactId: row.id,
        error: errorMessage(err),
      });
      result.failed++;
    }
  }
}
