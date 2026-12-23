import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PreviewTokenError,
  signPreviewToken,
  verifyPreviewToken,
} from '../src/services/preview-token.js';

const SECRET = 'q'.repeat(32);

describe('preview token', () => {
  beforeEach(() => {
    vi.stubEnv('PREVIEW_TOKEN_SECRET', SECRET);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('round-trips a signed preview payload', () => {
    const token = signPreviewToken({
      planId: 'plan-1',
      incomplete: false,
      previewHash: 'hash',
      blocking: [],
      rows: [{ userId: 'u1', name: '张三' }],
    });
    const payload = verifyPreviewToken(token);
    expect(payload).toMatchObject({
      v: 1,
      kid: 'v1',
      purpose: 'respondent-import',
      planId: 'plan-1',
      incomplete: false,
      rows: [{ userId: 'u1', name: '张三' }],
    });
  });

  it('rejects tampered tokens and expired tokens', () => {
    const token = signPreviewToken({
      planId: 'plan-1',
      incomplete: false,
      previewHash: 'hash',
      blocking: [],
      rows: [{ userId: 'u1', name: '张三' }],
    });
    const tampered = `${token.slice(0, -2)}xx`;
    expect(() => verifyPreviewToken(tampered)).toThrow(PreviewTokenError);
    const expired = signPreviewToken(
      {
        planId: 'plan-1',
        incomplete: false,
        previewHash: 'hash',
        blocking: [],
        rows: [{ userId: 'u1', name: '张三' }],
      },
      Date.now() - 20 * 60 * 1000
    );
    expect(() => verifyPreviewToken(expired)).toThrow(PreviewTokenError);
  });

  it('fails closed when the dedicated secret is missing', () => {
    vi.stubEnv('PREVIEW_TOKEN_SECRET', '');
    expect(() =>
      signPreviewToken({
        planId: 'plan-1',
        incomplete: false,
        previewHash: 'hash',
        blocking: [],
        rows: [],
      })
    ).toThrow(PreviewTokenError);
  });
});
