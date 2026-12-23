import { describe, expect, it } from 'vitest';
import { anonymizeReportFields } from '../src/utils/report-anonymizer.js';

describe('M1b report field anonymizer', () => {
  it('anonymizes every free-text field while preserving structure and unknown keys', () => {
    const report = {
      content: '电话 13800000000 邮箱 test@example.com',
      keyFindings: ['联系人 13800000001'],
      recommendations: ['请联系 test2@example.com'],
      emergentTags: ['参与者张三说很重要'],
      sentiment: 'positive test@example.com',
      dimensionTags: [
        {
          dimensionId: 'dim-13800000002',
          label: 'test3@example.com',
          quotes: ['quote 13800000003'],
          sentiment: 'positive',
        },
      ],
      createdAt: new Date('2026-01-01T00:00:00Z'),
    };
    const safe = anonymizeReportFields(report);
    const serialized = JSON.stringify(safe);
    expect(serialized).not.toContain('13800000000');
    expect(serialized).not.toContain('13800000001');
    expect(serialized).not.toContain('13800000002');
    expect(serialized).not.toContain('13800000003');
    expect(serialized).not.toContain('test@example.com');
    expect(serialized).not.toContain('test2@example.com');
    expect(serialized).not.toContain('test3@example.com');
    expect(serialized).not.toContain('张三说');
    expect(safe.createdAt).toEqual(report.createdAt);
    expect(safe.dimensionTags?.[0].sentiment).toBe('positive');
  });
});
