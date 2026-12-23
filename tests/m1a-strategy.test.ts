import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  parseLLMResponse,
  resultFromParsed,
  strategyOf,
} from '../src/services/followup.service.js';
import { promptService } from '../src/services/prompt.service.js';

const strategyPromptVars = {
  conversationHistory: '',
  currentQuestion: '您的工作经历？',
  questionProgress: '1/4',
  followupCount: '0',
  maxFollowups: '5',
  userAnswer: '我在做开发。',
  userName: '受访者',
  answerDepthHint: '',
  lastQuestionFlag: '',
  nextQuestionFlag: '下一题：挑战？',
};

describe('M1a strategy contract (AC-M1-01/02)', () => {
  it('renders the smart-response prompt with 1-10 and no 1-9', () => {
    const prompt = promptService.render('generateSmartResponse', strategyPromptVars);
    expect(prompt).toContain('1-10');
    expect(prompt).not.toContain('1-9');
  });

  it('updates the strategy statement doc to ten strategies including the tenth', () => {
    const doc = readFileSync('docs/code-race-8th/01-陈述文档.md', 'utf8');
    expect(doc).toContain('10 种应对策略');
    expect(doc).not.toContain('9 种应对策略');
    expect(doc).toContain('已答 / 前提已锁定');
  });

  it.each([
    [1, 1],
    [10, 10],
    ['1', 1],
    ['9', 9],
    ['10', 10],
  ])('accepts strategy %j as %i', (value, expected) => {
    expect(strategyOf({ strategy: value })).toBe(expected);
  });

  it.each([
    0,
    11,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '01',
    '1.0',
    ' 1 ',
    '+1',
    '１',
    '10.0',
    '',
    true,
    null,
    { value: 1 },
    [1],
    undefined,
  ])('rejects strategy %j as null', (value) => {
    expect(strategyOf({ strategy: value })).toBeNull();
  });

  it('returns null when strategy is missing', () => {
    expect(strategyOf({})).toBeNull();
  });

  it('accepts numeric 1.0 after JSON.parse as 1', () => {
    const parsed = parseLLMResponse('{"action":"FOLLOWUP","response":"继续","strategy":1.0}');
    expect(parsed?.strategy).toBe(1);
  });

  it('treats missing or invalid strategy in parsed payloads as null', () => {
    expect(parseLLMResponse('{"action":"NEXT","response":"好"}')?.strategy).toBeNull();
    expect(parseLLMResponse('{"action":"NEXT","response":"好","strategy":0}')?.strategy).toBeNull();
    expect(
      parseLLMResponse('{"action":"NEXT","response":"好","strategy":11}')?.strategy
    ).toBeNull();
    expect(parseLLMResponse('{"action":"NEXT","response":"好","strategy":"10"}')?.strategy).toBe(
      10
    );
    expect(parseLLMResponse('not json')).toBeNull();
  });

  it('passes parsed strategy through resultFromParsed, including capped follow-ups', () => {
    const parsed = {
      thinking: '',
      strategy: 10,
      action: 'NEXT' as const,
      response: '好的，下一题？',
    };
    expect(resultFromParsed(parsed, 0, 5, '下一题？').strategy).toBe(10);

    const capped = resultFromParsed(
      { thinking: '', strategy: 4, action: 'FOLLOWUP', response: '再展开吗？' },
      5,
      5,
      '下一题？'
    );
    expect(capped.action).toBe('NEXT');
    expect(capped.strategy).toBe(4);
  });

  it('keeps strategy null on the unparseable fallback result', () => {
    const parsed = parseLLMResponse('not json');
    expect(parsed).toBeNull();
  });
});
