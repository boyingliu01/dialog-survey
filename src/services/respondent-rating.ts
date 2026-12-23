/** M1a (#288): acknowledgement sent after a respondent rating is stored. */
export const RATING_THANKS = '感谢您的评分！';

/**
 * Parse a pure rating message: ASCII 1-5, optionally followed by whitespace and
 * the character 分. Anything else (full-width digits, "05", prose, other
 * numbers) is not a rating and returns null.
 */
export function parseRatingMessage(content: string): number | null {
  const match = /^([1-5])(?:\s*分)?$/u.exec(content.trim());
  if (!match) return null;
  return Number(match[1]);
}
