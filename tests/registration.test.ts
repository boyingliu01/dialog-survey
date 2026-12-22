import { describe, expect, it, vi } from 'vitest';
import {
  REGISTRATION_KEYWORD,
  handleRegistration,
  isRegistration,
} from '../src/services/registration.js';

describe('registration keyword', () => {
  it('recognises the exact registration keyword and trailing whitespace', () => {
    expect(isRegistration(REGISTRATION_KEYWORD)).toBe(true);
    expect(isRegistration(`  ${REGISTRATION_KEYWORD}  `)).toBe(true);
    expect(isRegistration(`${REGISTRATION_KEYWORD} 老师`)).toBe(false);
    expect(isRegistration('其他消息')).toBe(false);
  });

  it('acknowledges registration and records the userId without starting an interview', async () => {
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
});
