import { describe, expect, it } from 'vitest';
import { DirectoryError, classifyDirectoryError } from '../src/integrations/directory.js';

describe('classifyDirectoryError', () => {
  it('keeps an existing DirectoryError unchanged', () => {
    const original = new DirectoryError('not_found', 'missing');
    expect(classifyDirectoryError(original)).toBe(original);
  });

  it('maps DingTalk error messages onto stable codes', () => {
    expect(classifyDirectoryError(new Error('缺少参数 corpid or appkey')).code).toBe(
      'not_configured'
    );
    expect(
      classifyDirectoryError(new Error('requiredScopes [qyapi_get_member] (errcode: 88)')).code
    ).toBe('permission_denied');
    expect(classifyDirectoryError(new Error('user not found (errcode: 60121)')).code).toBe(
      'not_found'
    );
    expect(classifyDirectoryError(new Error('too_many_results: 超过上限')).code).toBe(
      'too_many_results'
    );
    expect(classifyDirectoryError(new Error('ECONNRESET')).code).toBe('upstream_error');
  });
});
