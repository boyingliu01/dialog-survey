import { describe, expect, it } from 'vitest';
import {
  TemplatePublishValidationError,
  assertTemplatePublishableContent,
  templateContentObject,
} from '../src/utils/template-publish-validator.js';

describe('M1b template publish validator', () => {
  it('rejects missing/invalid consent with exact publish messages', () => {
    expect(() => assertTemplatePublishableContent({})).toThrow('模板缺少知情同意文本，无法发布');
    expect(() => assertTemplatePublishableContent({ consent: { text: '  ' } })).toThrow(
      '模板缺少知情同意文本，无法发布'
    );
    try {
      assertTemplatePublishableContent({ consent: { text: 'ok', version: 'bad token' } });
      throw new Error('expected failure');
    } catch (err) {
      expect(err).toBeInstanceOf(TemplatePublishValidationError);
      expect((err as Error).message).toBe('模板知情同意配置无效');
    }
    expect(() =>
      assertTemplatePublishableContent({ consent: { text: 'ok' }, retention: { days: 0 } })
    ).toThrow('模板留存配置无效');
  });

  it('accepts valid consent and retention and parses template JSON safely', () => {
    expect(() =>
      assertTemplatePublishableContent({
        consent: { text: '同意说明', version: 'v1' },
        retention: { days: 30, withdrawalPolicy: 'delete', contact: '联系人' },
      })
    ).not.toThrow();
    expect(templateContentObject('{"consent":{"text":"ok"}}')).toEqual({
      consent: { text: 'ok' },
    });
    expect(templateContentObject('not-json')).toEqual({});
  });
});
