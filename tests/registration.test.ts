import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REGISTRATION_KEYWORD,
  handleRegistration,
  isJudgeRegistrationEnabled,
  isRegistration,
} from '../src/services/registration.js';

const ORIGINAL_FLAG = process.env['ENABLE_JUDGE_REGISTRATION'];

beforeEach(() => {
  delete process.env['ENABLE_JUDGE_REGISTRATION'];
});

afterEach(() => {
  if (ORIGINAL_FLAG === undefined) delete process.env['ENABLE_JUDGE_REGISTRATION'];
  else process.env['ENABLE_JUDGE_REGISTRATION'] = ORIGINAL_FLAG;
});

describe('registration keyword', () => {
  it('recognises the exact registration keyword and trailing whitespace', () => {
    expect(isRegistration(REGISTRATION_KEYWORD)).toBe(true);
    expect(isRegistration(`  ${REGISTRATION_KEYWORD}  `)).toBe(true);
    expect(isRegistration(`${REGISTRATION_KEYWORD} 老师`)).toBe(false);
    expect(isRegistration('其他消息')).toBe(false);
  });

  it('acknowledges registration and records the userId without starting an interview', async () => {
    process.env['ENABLE_JUDGE_REGISTRATION'] = '1';
    const append = vi.fn();
    const finishWithReply = vi.fn(async () => ({ success: true, response: 'reply' }));
    const result = await handleRegistration(
      { userId: '3077', content: REGISTRATION_KEYWORD, sessionWebhook: 'https://webhook' },
      { append, finishWithReply }
    );
    expect(result).not.toBeNull();
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ userId: '3077' }));
    expect(finishWithReply).toHaveBeenCalledWith(
      'https://webhook',
      expect.stringContaining('3077')
    );
  });

  it('does nothing for a non-registration message', async () => {
    process.env['ENABLE_JUDGE_REGISTRATION'] = '1';
    const append = vi.fn();
    const finishWithReply = vi.fn();
    const result = await handleRegistration(
      { userId: '3077', content: '普通回答', sessionWebhook: 'https://webhook' },
      { append, finishWithReply }
    );
    expect(result).toBeNull();
    expect(append).not.toHaveBeenCalled();
    expect(finishWithReply).not.toHaveBeenCalled();
  });

  it('is disabled by default: returns null without appending or replying', async () => {
    const append = vi.fn();
    const finishWithReply = vi.fn();
    const result = await handleRegistration(
      { userId: '3077', content: REGISTRATION_KEYWORD, sessionWebhook: 'https://webhook' },
      { append, finishWithReply }
    );
    expect(isJudgeRegistrationEnabled()).toBe(false);
    expect(result).toBeNull();
    expect(append).not.toHaveBeenCalled();
    expect(finishWithReply).not.toHaveBeenCalled();
  });
});
