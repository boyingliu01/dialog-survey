import { describe, expect, it } from 'vitest';
import { RATING_THANKS, parseRatingMessage } from '../src/services/respondent-rating.js';

describe('M1a respondent rating parser (AC-M1-07)', () => {
  it.each([
    ['5', 5],
    [' 3 ', 3],
    ['2分', 2],
    ['4 分', 4],
    ['1', 1],
  ])('accepts %j as %i', (content, expected) => {
    expect(parseRatingMessage(content)).toBe(expected);
  });

  it.each(['0', '6', '05', '５', '4.0', '4.5', '分', '5分吧', '挺好5分', '', '   ', '报名'])(
    'rejects %j as null',
    (content) => {
      expect(parseRatingMessage(content)).toBeNull();
    }
  );

  it('exposes the fixed acknowledgement text', () => {
    expect(RATING_THANKS).toBe('感谢您的评分！');
  });
});
