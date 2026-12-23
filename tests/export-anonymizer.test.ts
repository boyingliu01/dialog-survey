import { describe, expect, it } from 'vitest';
import { anonymizeExportData } from '../src/utils/export-anonymizer.js';

describe('M1b export anonymizer', () => {
  it('transforms only string values recursively and preserves structure/non-PII semantics', () => {
    const created = new Date('2026-01-01T00:00:00Z');
    const input = {
      template: { name: '姓名张三说', questions: ['问题一'], nested: { count: 3, active: true } },
      invitee: { name: '张三说', phone: '13800000000', email: 'a@b.com', custom: '正常文本' },
      responses: [{ id: 'q0', content: '我的回答', depth: 1 }],
      report: null,
      createdAt: created,
    };
    const output = anonymizeExportData(input);
    expect(output).not.toBe(input);
    expect(output.template.questions).toEqual(['问题一']);
    expect(output.template.nested).toEqual({ count: 3, active: true });
    expect(output.invitee.custom).toBe('正常文本');
    expect(output.responses[0]).toEqual({ id: 'q0', content: '我的回答', depth: 1 });
    expect(output.report).toBeNull();
    expect(output.createdAt).toBe(created);
    expect(JSON.stringify(output)).not.toContain('13800000000');
    expect(JSON.stringify(output)).not.toContain('a@b.com');
    expect(output.invitee.name).toBe('[匿名用户]');
  });
});
