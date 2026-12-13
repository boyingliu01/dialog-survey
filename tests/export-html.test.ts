import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExportService } from '../src/services/export.service.js';
import type { PrismaClient } from '../src/utils/prisma-client.js';

vi.mock('../src/utils/logger.js', () => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
}));

/**
 * @test REQ-EXPORT-HTML
 * @intent `renderPdfHtml` 的产物是 PDF 的全部内容来源，但它被 Chromium 挡在测试之外：
 *   缺少浏览器时所有 PDF 用例都会失败，HTML 本身从未被断言过。这些用例直接调用渲染，
 *   在**不需要 Chromium** 的前提下覆盖分页结构、转义与对话记录 —— 也是 2026-12-07
 *   把 73 行的 `renderPdfHtml` 拆成 `headerParts` / `dialogRows` / `PDF_STYLE` 时的回归网。
 * @covers 头部字段顺序、机器人/受访者分行与底色、HTML 转义、换行转 <br>、报告区拼接
 */
describe('renderPdfHtml (pure, no browser)', () => {
  // Built here rather than reusing the outer `service`: that one is created in
  // the outer beforeEach, and depending on it would make these cases fail for
  // reasons unrelated to rendering.
  let renderer: ExportService;
  beforeEach(() => {
    // ASSETS_DIR points at the repo's real font so loadCjkFontCss takes its
    // normal path; the assertions here are about markup, not the font.
    // Positional args: (prisma, reportsDir, assetsDir). Rendering never touches
    // the prisma client, so an empty object is enough — but the assets dir is
    // real so loadCjkFontCss behaves as it does in production.
    renderer = new ExportService(
      {} as PrismaClient,
      mkdtempSync(join(tmpdir(), 'export-html-')),
      'assets/fonts'
    );
  });

  const interview = {
    userId: 'u-42',
    status: 'COMPLETED',
    messages: [
      { role: 'assistant', content: '介绍一下你自己' },
      { role: 'user', content: '第一行\n第二行 <script>alert(1)</script>' },
    ],
    responses: [{ questionId: 'q0', content: 'a', isFollowup: false, followupDepth: 0 }],
  };

  // `renderPdfHtml` is private: this reaches it the way the class itself does,
  // rather than widening the API just for a test.
  const render = (
    svc: ExportService,
    iv: unknown,
    report: unknown,
    invitee: { name?: string; phone?: string }
  ) =>
    (
      svc as unknown as {
        renderPdfHtml: (a: unknown, b: unknown, c: unknown) => string;
      }
    ).renderPdfHtml(iv, report, invitee);

  it('puts the header fields in a fixed order and omits absent invitee data', () => {
    const html = render(renderer, interview, null, {});
    expect(html).toContain('用户: u-42');
    expect(html).toContain('状态: COMPLETED');
    // No plan data => no 姓名/电话 entries at all (not empty ones).
    expect(html).not.toContain('姓名:');
    expect(html).not.toContain('电话:');
    expect(html.indexOf('用户:')).toBeLessThan(html.indexOf('状态:'));
  });

  it('includes name and phone when the invitee data has them', () => {
    const html = render(renderer, interview, null, { name: '张三', phone: '13800138000' });
    expect(html).toContain('姓名: 张三');
    expect(html).toContain('电话: 13800138000');
  });

  it('labels each row by role and tints only the bot turns', () => {
    const html = render(renderer, interview, null, {});
    expect(html).toContain('🤖 机器人');
    expect(html).toContain('👤 受访者');
    // Both cells of an assistant row carry the tint, and no cell of the user's
    // row does — so two occurrences for one bot turn, not one.
    expect(html.split('background:#f0f7ff').length - 1).toBe(2);
  });

  it('escapes HTML and converts newlines, so a typed tag stays text', () => {
    const html = render(renderer, interview, null, {});
    // The <script> a respondent typed must be inert text...
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    // ...while a real line break still renders.
    expect(html).toContain('第一行<br>第二行');
  });

  it('omits the report section when there is no report, and includes it otherwise', () => {
    // The heading is rendered by `renderReportSection`; with no report the whole
    // block is absent, which is why the caller's template is written as an
    // interpolation that can collapse to an empty string.
    expect(render(renderer, interview, null, {})).not.toContain('访谈分析总结');
    const html = render(
      renderer,
      interview,
      {
        content: '### 结论',
        keyFindings: ['要点一'],
        sentiment: 'positive',
        recommendations: ['建议'],
      },
      {}
    );
    expect(html).toContain('访谈分析总结');
    expect(html).toContain('要点一');
    expect(html).toContain('建议');
  });
});
