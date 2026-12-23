/**
 * Lightweight "报名" (registration) command for collecting a judge's DingTalk
 * userId without a phone-number lookup or a group-member API permission.
 *
 * When a judge sends the exact keyword to the bot, we record {userId, name?, at}
 * to a JSONL file and acknowledge with the userId. No interview is started, so
 * the registration turn cannot interfere with an interview plan. The operator
 * reads the JSONL to obtain the userids and imports them into the plan.
 */

import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isEnvFlagEnabled } from '../utils/env-flag.js';
import { error, info } from '../utils/logger.js';
import type { ProcessResult } from '../utils/stream-message-utils.js';

/** The exact keyword a judge sends to register. */
export const REGISTRATION_KEYWORD = '报名';

/** True when the competition/demo judge-registration feature is enabled. */
export function isJudgeRegistrationEnabled(): boolean {
  return isEnvFlagEnabled('ENABLE_JUDGE_REGISTRATION');
}

/** Where registrations are appended; override with REGISTRATION_FILE. */
export function registrationFile(): string {
  return process.env['REGISTRATION_FILE'] || '/app/reports/registrations.jsonl';
}

/** True when the message is exactly the registration keyword (ignoring outer spaces). */
export function isRegistration(content: string): boolean {
  return content.trim() === REGISTRATION_KEYWORD;
}

export interface RegistrationRecord {
  userId: string;
  at: string;
}

export interface RegistrationDeps {
  append: (record: RegistrationRecord) => Promise<void>;
  finishWithReply: (
    webhook: string | undefined,
    response: string,
    interviewId?: string
  ) => Promise<ProcessResult>;
}

/** Default append: JSONL line to the configured registration file. */
export async function appendRegistration(record: RegistrationRecord): Promise<void> {
  const file = registrationFile();
  try {
    await mkdir(dirname(file), { recursive: true });
    await appendFile(file, `${JSON.stringify(record)}\n`, 'utf8');
  } catch (e) {
    error('Failed to record judge registration', {
      userId: record.userId,
      file,
      error: e instanceof Error ? e.message : String(e),
    });
    throw e;
  }
}

/**
 * Handle a registration turn. Returns a ProcessResult when the message was a
 * registration (turn consumed), or null to let the normal interview flow run.
 */
export async function handleRegistration(
  parsed: { userId: string; content: string; sessionWebhook?: string },
  deps: RegistrationDeps
): Promise<ProcessResult | null> {
  if (!isJudgeRegistrationEnabled()) return null;
  if (!isRegistration(parsed.content)) return null;

  const record: RegistrationRecord = { userId: parsed.userId, at: new Date().toISOString() };
  await deps.append(record);
  info('Judge registration recorded', { userId: parsed.userId });

  return deps.finishWithReply(
    parsed.sessionWebhook,
    `已收到报名，您的钉钉 UserID 是：${parsed.userId}。评委访谈邀请稍后发送，请留意工作通知。`
  );
}
