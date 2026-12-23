// @no-test-required: these helpers were extracted verbatim from src/server.ts;
// their behaviour is exercised by tests/server.test.ts and the new
// tests/export-grouping.test.ts. A co-located test file would restate those suites.
import cron from 'node-cron';
import { messageSender } from './integrations/dingtalk/message-sender.js';
import { TemplateRepository } from './repositories/template.repository.js';
import type { AuditCleanupService } from './services/audit-cleanup.service.js';
import type { InterviewTimeoutService } from './services/interview-timeout.service.js';
import type { RetentionCleanupService } from './services/retention-cleanup.service.js';
import { error, info, warn } from './utils/logger.js';
import type { PrismaClient } from './utils/prisma-client.js';

/**
 * Schedule the daily 2:00 AM audit-log cleanup.
 *
 * Every run is tracked in `activeTasks` for its whole duration -- including while it
 * is being awaited -- so shutdown can wait for a cleanup that is mid-flight instead
 * of disconnecting Prisma underneath it.
 */
export function scheduleAuditCleanup(
  auditCleanup: AuditCleanupService,
  activeTasks: Set<Promise<unknown>>
): ReturnType<typeof cron.schedule> {
  const task = cron.schedule('0 2 * * *', async () => {
    const cleanupRun = auditCleanup.cleanupOldLogs(90).catch((err: unknown) => {
      error('Audit cleanup cron job failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    activeTasks.add(cleanupRun);
    try {
      await cleanupRun;
    } finally {
      activeTasks.delete(cleanupRun);
    }
  });
  info('Audit cleanup cron scheduled (daily at 2:00 AM)');
  return task;
}

/** Schedule the daily 3:00 AM retention cleanup (all statuses + artifacts). */
export function scheduleRetentionCleanup(
  retentionCleanup: RetentionCleanupService,
  activeTasks: Set<Promise<unknown>>
): ReturnType<typeof cron.schedule> {
  const task = cron.schedule('0 3 * * *', async () => {
    const cleanupRun = retentionCleanup.cleanupExpired(new Date()).catch((err: unknown) => {
      error('Retention cleanup cron job failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    activeTasks.add(cleanupRun);
    try {
      await cleanupRun;
    } finally {
      activeTasks.delete(cleanupRun);
    }
  });
  info('Retention cleanup cron scheduled (daily at 3:00 AM)');
  return task;
}

/**
 * Schedule the hourly sweep that reminds, then closes, stalled interviews (#232).
 *
 * Hourly rather than per-minute on purpose: the idle threshold defaults to ONE HOUR,
 * so a tighter interval would just re-scan the same quiet interviews 59 times for no
 * new decision — and every nudge it did send needs `nudgeCount` persisted, which is a
 * write against the row it just scanned.
 *
 * Same task-tracking as the audit cleanup: a sweep in flight must be awaited during
 * shutdown rather than having Prisma disconnected underneath it.
 */
/**
 * Deliver a timeout nudge through the normal DingTalk sender (#232).
 *
 * A zero success count is logged rather than thrown: the sweep has already recorded
 * `nudgeCount`, so a failed delivery counts against the cap on purpose — otherwise a
 * broken credential would resend the same nudge every hour until the interview ended.
 */
export async function sendTimeoutNudge(userId: string, content: string): Promise<void> {
  const result = await messageSender.sendTextMessage([userId], content);
  if (result.successCount === 0) {
    warn('Timeout nudge could not be delivered', { userId, errors: result.errors });
  }
}

/** Question count from a template's stored content JSON, or 0 when it is unusable. */
export function questionsInContent(content: string): number {
  try {
    const parsed = JSON.parse(content) as { questions?: unknown };
    return Array.isArray(parsed.questions) ? parsed.questions.length : 0;
  } catch {
    return 0;
  }
}

/**
 * How many questions the interview's template has, for the progress copy (#232).
 *
 * Returns 0 when the template is gone or unparseable, and `nudgeMessage` degrades to
 * the progress-free wording rather than printing "第 1/0 题".
 */
export async function totalQuestionsOf(
  prisma: PrismaClient,
  templateId: string | undefined
): Promise<number> {
  if (!templateId) return 0;
  try {
    const template = await new TemplateRepository(prisma).findById(templateId);
    return template ? questionsInContent(template.content) : 0;
  } catch (err) {
    warn('Could not read template question count for the timeout nudge', {
      templateId,
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

export function scheduleTimeoutSweep(
  timeoutService: InterviewTimeoutService,
  activeTasks: Set<Promise<unknown>>
): ReturnType<typeof cron.schedule> {
  const task = cron.schedule('0 * * * *', async () => {
    const sweepRun = timeoutService.sweep().catch((err: unknown) => {
      error('Interview timeout sweep failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    activeTasks.add(sweepRun);
    try {
      await sweepRun;
    } finally {
      activeTasks.delete(sweepRun);
    }
  });
  info('Interview timeout sweep scheduled (hourly)');
  return task;
}
