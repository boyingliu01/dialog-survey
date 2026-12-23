import { describe, expect, it } from 'vitest';
import {
  ACTIVE_INTERVIEW_STATUSES,
  ANON_USER_PREFIX,
  TERMINAL_INTERVIEW_STATUSES,
  anonymizedUserId,
  isInteractiveActiveStatus,
  isReservedAnonymousUserId,
  isTerminalInterviewStatus,
} from '../src/utils/interview-status.js';

describe('M1b interview status sets and identity namespace', () => {
  it('classifies active and terminal statuses including the new values', () => {
    expect(ACTIVE_INTERVIEW_STATUSES).toContain('AWAITING_CONSENT');
    expect(TERMINAL_INTERVIEW_STATUSES).toContain('WITHDRAWN');
    expect(isInteractiveActiveStatus('AWAITING_CONSENT')).toBe(true);
    expect(isInteractiveActiveStatus('WITHDRAWN')).toBe(false);
    expect(isTerminalInterviewStatus('WITHDRAWN')).toBe(true);
    expect(isTerminalInterviewStatus('ACTIVE')).toBe(false);
  });

  it('reserves anon:v1: and generates independent random tokens', () => {
    expect(ANON_USER_PREFIX).toBe('anon:v1:');
    expect(isReservedAnonymousUserId('anon:v1:abc')).toBe(true);
    expect(isReservedAnonymousUserId('user-1')).toBe(false);
    const first = anonymizedUserId();
    const second = anonymizedUserId();
    expect(first).toMatch(/^anon:v1:[0-9a-f-]{36}$/);
    expect(first).not.toBe(second);
  });
});
