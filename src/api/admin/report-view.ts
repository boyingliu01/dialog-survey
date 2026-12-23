// @no-test-required: covered by tests/admin-templates-extra.test.ts and tests/admin-route-coverage.test.ts
/**
 * View-model builders for the interview report pages.
 *
 * The report pages render three shapes: the analysis section, the full
 * transcript and the Markdown download. Each builder returns the exact lines or
 * fields the template/destination expects, so the Markdown export and the HTML
 * page cannot drift apart.
 */

const SENTIMENT_LABELS: Record<string, string> = {
  positive: '积极',
  negative: '消极',
  neutral: '中性',
};

/** Header block of the Markdown report: who was interviewed, and the status. */
export function reportHeaderLines(
  interview: { userId: string; status: string },
  inviteeInfo: { name?: string; phone?: string },
  respondentRating?: number | null
): string[] {
  const lines = [`- **用户**: ${interview.userId}`];
  if (inviteeInfo.name) lines.push(`- **姓名**: ${inviteeInfo.name}`);
  if (inviteeInfo.phone) lines.push(`- **电话**: ${inviteeInfo.phone}`);
  lines.push(...ratingHeaderLines(respondentRating));
  lines.push(`- **状态**: ${interview.status}`, '', '---', '', '## 访谈对话记录', '');
  return lines;
}

/** Header line for the respondent rating; empty when the interview is unrated. */
function ratingHeaderLines(respondentRating?: number | null): string[] {
  if (respondentRating == null) return [];
  return [`- **受访者评分**: ${respondentRating}/5`];
}

/** The transcript, one labelled block per message. */
export function transcriptLines(messages: Array<{ role: string; content: string }>): string[] {
  const lines: string[] = [];
  for (const m of messages) {
    const roleLabel = m.role === 'assistant' ? '🤖 机器人' : '👤 受访者';
    lines.push(`**${roleLabel}**：`, '', m.content, '');
  }
  return lines;
}

/** The analysis section, omitted entirely when no report exists yet. */
export function analysisSectionLines(report: {
  content?: string | null;
  sentiment?: string | null;
  keyFindings?: string[] | null;
  recommendations?: string[] | null;
}): string[] {
  const lines = ['---', '', '## 访谈分析总结', '', report.content ?? '', ''];
  if (report.sentiment) {
    lines.push(`**情感分析**: ${labelSentiment(report.sentiment)}`, '');
  }
  // Each block is "heading, blank line, bullets, blank line" -- trailing blank
  // separators throughout, so the sections stay visually distinct in Markdown.
  if (report.keyFindings?.length) {
    lines.push('**关键发现**：', '', ...report.keyFindings.map((f) => `- ${f}`), '');
  }
  if (report.recommendations?.length) {
    lines.push('**建议**：', '', ...report.recommendations.map((r) => `- ${r}`), '');
  }
  return lines;
}

/**
 * The localised sentiment label, falling back to the raw value.
 *
 * Falls back rather than dropping the line: an unrecognised sentiment is still
 * information the analyst supplied, and hiding it would make the section look
 * like a report that simply had no sentiment.
 */
function labelSentiment(sentiment: string): string {
  return SENTIMENT_LABELS[sentiment] ?? sentiment;
}
