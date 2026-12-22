import { describe, expect, it } from 'vitest';
import { answerDepthHint } from '../src/services/followup.service.js';

/**
 * A short answer usually still has a concrete scene/detail to uncover. The model
 * treated "因为喜欢唱歌，我参加了合唱团。明年还想参加排球队。" as complete and
 * moved on; a human interviewer would dig one level deeper. A deterministic hint
 * makes that nudge reliable instead of depending on the model's mood.
 */
describe('answerDepthHint', () => {
  const budget = { followupCount: 0, maxFollowups: 5 };

  it('asks for a follow-up when the answer is short and budget remains', () => {
    const hint = answerDepthHint('因为喜欢唱歌，我参加了合唱团。', false, budget);
    expect(hint).toContain('FOLLOWUP');
    expect(hint).toContain('较短');
  });

  it('is silent when the answer is already detailed', () => {
    const detailed =
      '我参加了合唱团，每周三晚上排练两小时，去年校庆晚会我们唱了一首原创歌曲，' +
      '当时台下两千多人，我紧张得手心出汗，但唱到副歌时全场跟唱，那种感觉特别棒。';
    expect(answerDepthHint(detailed, false, budget)).toBe('');
  });

  it('is silent on the last question', () => {
    expect(answerDepthHint('还好吧', true, budget)).toBe('');
  });

  it('is silent when the follow-up budget is exhausted', () => {
    expect(answerDepthHint('还好吧', false, { followupCount: 5, maxFollowups: 5 })).toBe('');
  });
});
