import { afterEach, describe, expect, it, vi } from 'vitest';
import { positiveEnvInt } from '../src/utils/env-number.js';

describe('positiveEnvInt', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('returns the parsed integer of a positive setting', () => {
    vi.stubEnv('DSH_TEST_POSITIVE_INT', '7');
    expect(positiveEnvInt('DSH_TEST_POSITIVE_INT', 3)).toBe(7);
  });

  it('falls back when the value is zero, negative, or unparsable', () => {
    for (const raw of ['0', '-5', 'not-a-number']) {
      vi.stubEnv('DSH_TEST_POSITIVE_INT', raw);
      expect(positiveEnvInt('DSH_TEST_POSITIVE_INT', 3)).toBe(3);
    }
  });
});
