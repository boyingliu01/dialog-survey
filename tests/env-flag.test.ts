import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isWebSearchEnabled } from '../src/integrations/web-search.js';
import { isJudgeRegistrationEnabled } from '../src/services/registration.js';
import { isEnvFlagEnabled } from '../src/utils/env-flag.js';

const ORIGINAL_JUDGE = process.env['ENABLE_JUDGE_REGISTRATION'];
const ORIGINAL_SEARCH = process.env['ENABLE_WEB_SEARCH'];

function restore(name: string, original: string | undefined): void {
  if (original === undefined) delete process.env[name];
  else process.env[name] = original;
}

describe('isEnvFlagEnabled', () => {
  afterEach(() => {
    restore('ENABLE_JUDGE_REGISTRATION', ORIGINAL_JUDGE);
    restore('ENABLE_WEB_SEARCH', ORIGINAL_SEARCH);
  });

  it.each(['1', 'true', 'TRUE', 'Yes', ' true ', 'YES'])('treats %j as enabled', (value) => {
    expect(isEnvFlagEnabled('TEST_FLAG', { TEST_FLAG: value })).toBe(true);
  });

  it.each(['', '0', 'false', 'no', 'on', 'mixedCaseFalse', '2', 'enabled'])(
    'treats %j as disabled',
    (value) => {
      expect(isEnvFlagEnabled('TEST_FLAG', { TEST_FLAG: value })).toBe(false);
    }
  );

  it('treats an unset flag as disabled', () => {
    expect(isEnvFlagEnabled('TEST_FLAG', {})).toBe(false);
  });

  it('keeps the two feature flags independent and defaults both off', () => {
    delete process.env['ENABLE_JUDGE_REGISTRATION'];
    delete process.env['ENABLE_WEB_SEARCH'];
    expect(isJudgeRegistrationEnabled()).toBe(false);
    expect(isWebSearchEnabled()).toBe(false);

    process.env['ENABLE_JUDGE_REGISTRATION'] = '1';
    expect(isJudgeRegistrationEnabled()).toBe(true);
    expect(isWebSearchEnabled()).toBe(false);

    delete process.env['ENABLE_JUDGE_REGISTRATION'];
    process.env['ENABLE_WEB_SEARCH'] = 'yes';
    expect(isJudgeRegistrationEnabled()).toBe(false);
    expect(isWebSearchEnabled()).toBe(true);
  });

  it('uses one parser implementation at every feature call site', () => {
    for (const file of ['src/services/registration.ts', 'src/integrations/web-search.ts']) {
      const source = readFileSync(file, 'utf8');
      expect(source).toContain('isEnvFlagEnabled');
      expect(source).not.toMatch(/\[\s*['"]1['"]\s*,\s*['"]true['"]\s*,\s*['"]yes['"]\s*\]/);
    }
    const followup = readFileSync('src/services/followup.service.ts', 'utf8');
    expect(followup).toContain('isWebSearchEnabled');
    expect(followup).not.toMatch(/\[\s*['"]1['"]\s*,\s*['"]true['"]\s*,\s*['"]yes['"]\s*\]/);
  });
});

describe('feature flag defaults', () => {
  beforeEach(() => {
    delete process.env['ENABLE_JUDGE_REGISTRATION'];
    delete process.env['ENABLE_WEB_SEARCH'];
  });

  afterEach(() => {
    restore('ENABLE_JUDGE_REGISTRATION', ORIGINAL_JUDGE);
    restore('ENABLE_WEB_SEARCH', ORIGINAL_SEARCH);
  });

  it('defaults both competition/demo features off', () => {
    expect(isJudgeRegistrationEnabled()).toBe(false);
    expect(isWebSearchEnabled()).toBe(false);
  });
});
