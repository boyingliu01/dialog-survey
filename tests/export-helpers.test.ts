import { describe, expect, it, vi } from 'vitest';
import {
  isRecord,
  loadInviteeInfo,
  reportMissingCjkFont,
  resetCjkFontWarningForTests,
  responseRows,
  summaryRows,
} from '../src/services/export.service.js';

/**
 * @test REQ-EXPORT-HELPERS
 * @intent Pure helpers behind export were only exercised through browser-gated e2e tests, leaving most mutants alive.
 * @covers isRecord, loadInviteeInfo, responseRows, summaryRows, buildExcelSheets, reportMissingCjkFont
 */
vi.mock('../src/utils/logger.js', () => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
}));

describe('isRecord', () => {
  it('accepts objects and arrays', () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord([])).toBe(true);
  });
  it('rejects null and primitives', () => {
    expect(isRecord(null)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord('x')).toBe(false);
    expect(isRecord(42)).toBe(false);
    expect(isRecord(true)).toBe(false);
  });
});

describe('loadInviteeInfo', () => {
  it('returns empty for non-array blobs', () => {
    expect(loadInviteeInfo(null, 'u1')).toEqual({});
    expect(loadInviteeInfo({ userId: 'u1' }, 'u1')).toEqual({});
    expect(loadInviteeInfo('u1', 'u1')).toEqual({});
  });
  it('returns empty when no entry matches', () => {
    expect(loadInviteeInfo([{ userId: 'other', name: 'X' }], 'u1')).toEqual({});
  });
  it('ignores non-object entries', () => {
    expect(loadInviteeInfo(['u1', 3, null, { userId: 'u1', name: 'ok' }], 'u1')).toEqual({
      name: 'ok',
    });
  });
  it('reads only string name and phone', () => {
    expect(loadInviteeInfo([{ userId: 'u1', name: '张三', phone: '138', age: 3 }], 'u1')).toEqual({
      name: '张三',
      phone: '138',
    });
    expect(loadInviteeInfo([{ userId: 'u1', name: 42, phone: null }], 'u1')).toEqual({});
  });
  it('does not merge later matching entries', () => {
    expect(
      loadInviteeInfo(
        [
          { userId: 'u1', name: 'first' },
          { userId: 'u1', phone: 'second' },
        ],
        'u1'
      )
    ).toEqual({ name: 'first' });
  });
});

describe('responseRows', () => {
  const responses = [
    { questionId: 'q1', content: 'A', isFollowup: false, followupDepth: 0 },
    { questionId: 'q2', content: 'B', isFollowup: true, followupDepth: 2 },
  ];
  it('prefers question text and falls back to id', () => {
    expect(responseRows(responses, { q1: '问题一' })).toEqual([
      { question: '问题一', answer: 'A', isFollowup: '否', followupDepth: 0 },
      { question: 'q2', answer: 'B', isFollowup: '是', followupDepth: 2 },
    ]);
  });
  it('returns empty for no responses', () => {
    expect(responseRows([], {})).toEqual([]);
  });
});

describe('summaryRows', () => {
  it('always emits the sentiment row', () => {
    expect(summaryRows({})).toEqual([{ 字段: '情感分析', 值: '' }]);
  });
  it('emits one row per finding and recommendation', () => {
    expect(
      summaryRows({ sentiment: 'positive', keyFindings: ['f1', 'f2'], recommendations: ['r1'] })
    ).toEqual([
      { 字段: '情感分析', 值: 'positive' },
      { 字段: '关键发现', 值: 'f1' },
      { 字段: '关键发现', 值: 'f2' },
      { 字段: '建议', 值: 'r1' },
    ]);
  });
  it('treats null arrays as empty', () => {
    expect(summaryRows({ sentiment: null, keyFindings: null, recommendations: null })).toEqual([
      { 字段: '情感分析', 值: '' },
    ]);
  });
});

describe('reportMissingCjkFont', () => {
  it('logs at error once until reset', async () => {
    const { error } = await import('../src/utils/logger.js');
    const err = vi.mocked(error);
    err.mockClear();
    resetCjkFontWarningForTests();
    reportMissingCjkFont('/assets/missing.otf');
    reportMissingCjkFont('/assets/missing.otf');
    expect(err).toHaveBeenCalledTimes(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('CJK font missing'), {
      fontPath: '/assets/missing.otf',
    });
    resetCjkFontWarningForTests();
  });
});
