import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectoryCandidate, DirectoryProvider } from '../src/integrations/directory.js';
import { PreviewTokenError, signPreviewToken } from '../src/services/preview-token.js';
import {
  RespondentDirectoryService,
  RespondentInputError,
  RespondentPreviewIncompleteError,
  RespondentPreviewInvalidError,
} from '../src/services/respondent-directory.service.js';

const SECRET = 's'.repeat(32);

function candidate(userId: string, name: string): DirectoryCandidate {
  return { userId, name };
}

function fakeProvider(overrides: Partial<DirectoryProvider> = {}): DirectoryProvider {
  return {
    searchUsers: vi.fn().mockResolvedValue([]),
    getUser: vi.fn().mockResolvedValue(null),
    lookupByPhone: vi.fn().mockResolvedValue(null),
    listDepartments: vi.fn().mockResolvedValue([]),
    listDepartmentUsers: vi.fn().mockResolvedValue({ items: [], truncated: false }),
    listGroups: vi.fn().mockResolvedValue({ items: [], truncated: false }),
    listGroupMembers: vi.fn().mockResolvedValue({ items: [], truncated: false }),
    ...overrides,
  };
}

describe('RespondentDirectoryService.resolve', () => {
  beforeEach(() => {
    vi.stubEnv('PREVIEW_TOKEN_SECRET', SECRET);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('resolves a unique name to an ok row with a preview token', async () => {
    const provider = fakeProvider({
      searchUsers: vi.fn().mockResolvedValue([candidate('u1', '张三')]),
    });
    const service = new RespondentDirectoryService(provider);
    const result = await service.resolve('plan-1', { names: ['张三'] });
    expect(result.ok).toBe(1);
    expect(result.results[0]).toMatchObject({
      status: 'ok',
      userId: 'u1',
      dingtalkName: '张三',
      inputName: '张三',
    });
    expect(result.previewToken).toBeTruthy();
  });

  it('returns ambiguous for multiple matches without a preview token', async () => {
    const provider = fakeProvider({
      searchUsers: vi.fn().mockResolvedValue([candidate('u1', '张三'), candidate('u2', '张三')]),
    });
    const result = await new RespondentDirectoryService(provider).resolve('plan-1', {
      names: ['张三'],
    });
    expect(result.ambiguous).toBe(1);
    expect(result.results[0]?.status).toBe('ambiguous');
    expect(result.results[0]?.candidates).toHaveLength(2);
    expect(result.previewToken).toBeUndefined();
  });

  it('returns not_found for an unknown user/phone/name', async () => {
    const provider = fakeProvider({
      getUser: vi.fn().mockResolvedValue(null),
      lookupByPhone: vi.fn().mockResolvedValue(null),
      searchUsers: vi.fn().mockResolvedValue([]),
    });
    const result = await new RespondentDirectoryService(provider).resolve('plan-1', {
      userIds: ['u-x'],
      phones: ['13800138000'],
      names: ['不存在'],
    });
    expect(result.results.map((r) => r.status)).toEqual(['not_found', 'not_found', 'not_found']);
  });

  it('dedupes userIds across selectors and counts deduped', async () => {
    const provider = fakeProvider({
      getUser: vi.fn().mockResolvedValue(candidate('u1', '张三')),
      searchUsers: vi.fn().mockResolvedValue([candidate('u1', '张三')]),
    });
    const result = await new RespondentDirectoryService(provider).resolve('plan-1', {
      userIds: ['u1'],
      names: ['张三'],
    });
    expect(result.total).toBe(1);
    expect(result.deduped).toBe(1);
    expect(result.ok).toBe(1);
  });

  it('adds a truncated row and marks incomplete when a department list truncates', async () => {
    const provider = fakeProvider({
      listDepartmentUsers: vi
        .fn()
        .mockResolvedValue({ items: [candidate('u1', '张三')], truncated: true }),
    });
    const result = await new RespondentDirectoryService(provider).resolve('plan-1', {
      departmentIds: [1],
    });
    expect(result.truncated).toBe(true);
    expect(result.results.map((r) => r.status)).toEqual(['ok', 'truncated']);
    expect(result.results[1]?.status).toBe('truncated');
  });

  it('validates empty input and oversized input', async () => {
    const service = new RespondentDirectoryService(fakeProvider());
    await expect(service.resolve('plan-1', {})).rejects.toBeInstanceOf(RespondentInputError);
    await expect(
      service.resolve('plan-1', { userIds: Array.from({ length: 2001 }, (_, i) => `u${i}`) })
    ).rejects.toBeInstanceOf(RespondentInputError);
  });

  it('marks timedOut rows when the deadline is already exceeded', async () => {
    const service = new RespondentDirectoryService(fakeProvider(), { deadlineMs: 0 });
    const result = await service.resolve('plan-1', { userIds: ['u1', 'u2'] });
    expect(result.timedOut).toBe(true);
    expect(result.results.every((r) => r.status === 'upstream_error')).toBe(true);
  });

  it('marks limited when provider call budget is exhausted', async () => {
    const provider = fakeProvider({
      getUser: vi.fn().mockResolvedValue(candidate('u1', '张三')),
    });
    const service = new RespondentDirectoryService(provider, { maxProviderCalls: 1 });
    const result = await service.resolve('plan-1', { userIds: ['u1', 'u2'] });
    expect(result.limited).toBe(true);
  });
});

describe('RespondentDirectoryService.commit', () => {
  beforeEach(() => {
    vi.stubEnv('PREVIEW_TOKEN_SECRET', SECRET);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('commits only token rows, using the server-side name', async () => {
    const provider = fakeProvider({
      searchUsers: vi.fn().mockResolvedValue([candidate('u1', '张三')]),
    });
    const service = new RespondentDirectoryService(provider);
    const resolved = await service.resolve('plan-1', { names: ['张三'] });
    const importMembers = vi
      .fn()
      .mockResolvedValue({ imported: 1, skipped: 0, interviewIds: ['i1'] });
    const result = await service.commit(
      'plan-1',
      resolved.previewToken as string,
      ['u1'],
      importMembers
    );
    expect(result.imported).toBe(1);
    expect(importMembers).toHaveBeenCalledWith('plan-1', [{ userId: 'u1', dingtalkName: '张三' }]);
  });

  it('rejects incomplete previews and userIds outside the token', async () => {
    const provider = fakeProvider({
      getUser: vi.fn().mockResolvedValue(candidate('u1', '张三')),
      searchUsers: vi.fn().mockResolvedValue([]),
    });
    const service = new RespondentDirectoryService(provider);
    const incomplete = await service.resolve('plan-1', { userIds: ['u1'], names: ['无此人'] });
    const importMembers = vi.fn();
    await expect(
      service.commit('plan-1', incomplete.previewToken as string, ['u1'], importMembers)
    ).rejects.toBeInstanceOf(RespondentPreviewIncompleteError);

    const ok = await service.resolve('plan-1', { userIds: ['u1'] });
    await expect(
      service.commit('plan-1', ok.previewToken as string, ['u-other'], importMembers)
    ).rejects.toBeInstanceOf(RespondentPreviewInvalidError);
    expect(importMembers).not.toHaveBeenCalled();
  });

  it('rejects a token bound to another plan and an expired token', async () => {
    const service = new RespondentDirectoryService(fakeProvider());
    const token = signPreviewToken({
      planId: 'plan-a',
      incomplete: false,
      previewHash: 'hash',
      blocking: [],
      rows: [{ userId: 'u1', name: '张三' }],
    });
    await expect(service.commit('plan-b', token, ['u1'], vi.fn())).rejects.toBeInstanceOf(
      RespondentPreviewInvalidError
    );
    const expired = signPreviewToken(
      {
        planId: 'plan-a',
        incomplete: false,
        previewHash: 'hash',
        blocking: [],
        rows: [{ userId: 'u1', name: '张三' }],
      },
      Date.now() - 20 * 60 * 1000
    );
    await expect(service.commit('plan-a', expired, ['u1'], vi.fn())).rejects.toBeInstanceOf(
      PreviewTokenError
    );
  });

  it('fails closed when PREVIEW_TOKEN_SECRET is missing', async () => {
    vi.stubEnv('PREVIEW_TOKEN_SECRET', '');
    const service = new RespondentDirectoryService(
      fakeProvider({ getUser: vi.fn().mockResolvedValue(candidate('u1', '张三')) })
    );
    await expect(service.resolve('plan-1', { userIds: ['u1'] })).rejects.toMatchObject({
      code: 'not_configured',
    });
  });
});
