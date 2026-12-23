import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { reportHeaderLines } from '../src/api/admin/report-view.js';
import { promptService } from '../src/services/prompt.service.js';

function productionSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'generated') continue;
      out.push(...productionSourceFiles(full));
    } else if (/\.(ts|njk)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('M1a model self-rating removal (AC-M1-05/06/08)', () => {
  it('removes interviewerRating from the dimension analysis prompt', () => {
    const prompt = promptService.render('analyzeWithDimensions', {
      dimensions: '[]',
      qaPairs: 'Q: 你好\nA: 你好',
    });
    expect(prompt).not.toContain('interviewerRating');
    expect(prompt).not.toContain('满意度评分');
  });

  it('keeps production src free of interviewerRating references', () => {
    const offenders = productionSourceFiles('src').filter((file) =>
      fs.readFileSync(file, 'utf8').includes('interviewerRating')
    );
    expect(offenders).toEqual([]);
  });

  it('shows respondent rating in the Markdown header when present and omits it otherwise', () => {
    const withRating = reportHeaderLines(
      { userId: 'u1', status: 'COMPLETED' },
      { name: '张三' },
      4
    );
    expect(withRating).toContain('- **受访者评分**: 4/5');
    expect(withRating.join('\n')).not.toContain('interviewerRating');

    const withoutRating = reportHeaderLines({ userId: 'u1', status: 'COMPLETED' }, {});
    expect(withoutRating.join('\n')).not.toContain('受访者评分');
    expect(withoutRating.join('\n')).not.toContain('interviewerRating');
  });

  it('renders the respondent rating in report-detail.njk when present', () => {
    const template = fs.readFileSync('src/views/admin/content/report-detail.njk', 'utf8');
    expect(template).toContain('受访者评分');
    expect(template).toContain('interview.respondentRating');
    expect(template).not.toContain('interviewerRating');
  });
});
