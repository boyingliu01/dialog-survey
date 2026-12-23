/**
 * M1b (#291): explicit interview status sets shared across services.
 *
 * Interactive-active statuses may only have one row per user at a time;
 * terminal statuses never transition back into an active interview.
 */
import { randomUUID } from 'node:crypto';

export const ACTIVE_INTERVIEW_STATUSES = [
  'PENDING',
  'ACTIVE',
  'PROCESSING',
  'WAITING',
  'AWAITING_CONSENT',
] as const;

export const TERMINAL_INTERVIEW_STATUSES = [
  'COMPLETED',
  'CANCELLED',
  'INTERRUPTED',
  'WITHDRAWN',
] as const;

export type ActiveInterviewStatus = (typeof ACTIVE_INTERVIEW_STATUSES)[number];
export type TerminalInterviewStatus = (typeof TERMINAL_INTERVIEW_STATUSES)[number];

export const ANON_USER_PREFIX = 'anon:v1:';
export const ANONYMIZED_CONTACT_FALLBACK = '本次访谈组织方';

export function isInteractiveActiveStatus(status: string): boolean {
  return (ACTIVE_INTERVIEW_STATUSES as readonly string[]).includes(status);
}

export function isTerminalInterviewStatus(status: string): boolean {
  return (TERMINAL_INTERVIEW_STATUSES as readonly string[]).includes(status);
}

export function isReservedAnonymousUserId(userId: string | null | undefined): boolean {
  return typeof userId === 'string' && userId.startsWith(ANON_USER_PREFIX);
}

export function anonymizedUserId(): string {
  return `${ANON_USER_PREFIX}${randomUUID()}`;
}
