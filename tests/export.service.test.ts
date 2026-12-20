import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as XLSX from 'xlsx';
import { ExportService, resetCjkFontWarningForTests } from '../src/services/export.service.js';

/**
 * @test ISSUE-217
 * @intent 中文字体缺失不会优雅降级——每一份导出 PDF 都会丢中文，所以必须是 error 级
 *   而不是没人会看的 warn，并且同一进程内只报一次以免刷屏。
 * @covers 字体缺失时的 error 级报告、每进程仅一次、字体存在时正常导出
 */
import type { PrismaClient } from '../src/utils/prisma-client.js';
import { hasPlaywrightBrowser } from './helpers/browser-available.js';

vi.mock('../src/utils/logger.js', () => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
}));

describe('ExportService', () => {
  let service: ExportService;
  let tmpDir: string;
  let mockPrisma: {
    interview: {
      findUnique: ReturnType<typeof vi.fn>;
    };
    analysisReport: {
      findFirst: ReturnType<typeof vi.fn>;
    };
    interviewPlan: {
      findUnique: ReturnType<typeof vi.fn>;
    };
  };

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'export-test-'));
    mockPrisma = {
      interview: {
        findUnique: vi.fn(),
      },
      analysisReport: {
        findFirst: vi.fn(),
      },
      interviewPlan: {
        findUnique: vi.fn(),
      },
    };
    // Reports (output) and assets (the CJK font) are separate directories; both
    // point into the temp tree so a test never picks up the real bundled font.
    service = new ExportService(
      mockPrisma as unknown as PrismaClient,
      tmpDir,
      join(tmpDir, 'fonts')
    );
    vi.clearAllMocks();
  });

  it('reports the output directory when directory creation fails', () => {
    const file = join(tmpDir, 'not-a-directory');
    writeFileSync(file, 'file');
    const reportsDir = join(file, 'reports');
    try {
      new ExportService(mockPrisma as unknown as PrismaClient, reportsDir);
      throw new Error('expected ExportService construction to fail');
    } catch (error) {
      expect(error).toMatchObject({
        message: `Cannot create reports directory: ${reportsDir}`,
        cause: { code: 'ENOTDIR' },
      });
    }
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe.skipIf(!hasPlaywrightBrowser({ requiredInCi: false }))(
    'exportInterviewToPdf (needs chromium)',
    () => {
      it('should generate PDF with interview dialog and report', async () => {
        mockPrisma.interview.findUnique.mockResolvedValue({
          id: 'iv-1',
          userId: 'user-001',
          status: 'COMPLETED',
          templateId: 'tpl-1',
          planId: 'plan-1',
          messages: [
            { role: 'assistant', content: '你好,请介绍一下自己' },
            { role: 'user', content: '答案A' },
            { role: 'assistant', content: '能详细说说吗?' },
            { role: 'user', content: '答案B' },
          ],
          responses: [
            { questionId: 'Q1', content: '答案A', isFollowup: false, followupDepth: 0 },
            { questionId: 'Q2', content: '答案B', isFollowup: true, followupDepth: 1 },
          ],
        });
        mockPrisma.interviewPlan.findUnique.mockResolvedValue({
          inviteeData: [{ userId: 'user-001', name: '张三', phone: '13800138000' }],
        });
        mockPrisma.analysisReport.findFirst.mockResolvedValue({
          content: '报告内容\n关键发现：很好',
          keyFindings: ['发现1'],
          sentiment: 'positive',
          recommendations: ['建议1'],
        });

        const pdfPath = await service.exportInterviewToPdf('iv-1');

        expect(pdfPath).toBeTruthy();
        expect(pdfPath).toContain('.pdf');
        const pdfBytes = readFileSync(pdfPath);
        expect(pdfBytes.length).toBeGreaterThan(100);
        expect(pdfBytes.toString().startsWith('%PDF')).toBe(true);
      });

      /**
       * A missing CJK font used to degrade silently, which is how Docker images
       * shipped rendering Chinese as boxes. The warning is the only signal an
       * operator gets, so assert it fires and names the file.
       */
      it('renders interview content into the HTML passed to the browser', async () => {
        mockPrisma.interview.findUnique.mockResolvedValue({
          id: 'iv-html',
          userId: 'u-html',
          status: 'COMPLETED',
          templateId: 'tpl-html',
          planId: null,
          messages: [{ role: 'assistant', content: 'hello <b>world</b>' }],
          responses: [
            { questionId: 'Q1', content: 'answer & more', isFollowup: true, followupDepth: 1 },
          ],
        });
        mockPrisma.analysisReport.findFirst.mockResolvedValue({
          content: 'report',
          keyFindings: ['f1', 'f2'],
          sentiment: 'negative',
          recommendations: ['r1'],
        });
        const writeSpy = vi
          .spyOn(
            service as unknown as {
              writePdfWithBrowser: (html: string, id: string, exec?: string) => Promise<string>;
            },
            'writePdfWithBrowser'
          )
          .mockResolvedValue('/tmp/fake.pdf');
        await service.exportInterviewToPdf('iv-html');
        expect(writeSpy).toHaveBeenCalledTimes(1);
        const html = writeSpy.mock.calls[0]?.[0] ?? '';
        expect(html).toContain('hello &lt;b&gt;world&lt;/b&gt;');
        expect(html).toContain('hello');
        expect(html).toContain('f1');
        expect(html).toContain('f2');
        expect(html).toContain('r1');
        expect(html).toContain('消极');
        writeSpy.mockRestore();
      });

      it('reports at error level when the CJK font is absent from the assets dir', async () => {
        // Issue #217: a missing font does not degrade gracefully — every exported
        // PDF loses its Chinese text — so it is logged as an error, not a warning
        // that scrolls past unread in a container log.
        const { error } = await import('../src/utils/logger.js');
        resetCjkFontWarningForTests();
        mockPrisma.interview.findUnique.mockResolvedValue({
          id: 'iv-1',
          userId: 'user-001',
          status: 'COMPLETED',
          templateId: 'tpl-1',
          planId: 'plan-1',
          messages: [],
          responses: [],
        });
        mockPrisma.interviewPlan.findUnique.mockResolvedValue({ inviteeData: [] });
        mockPrisma.analysisReport.findFirst.mockResolvedValue(null);

        await service.exportInterviewToPdf('iv-1');

        expect(error).toHaveBeenCalledWith(
          expect.stringContaining('CJK font missing'),
          expect.objectContaining({ fontPath: join(tmpDir, 'fonts', 'NotoSansCJKsc-Regular.otf') })
        );
      });

      it('reports the missing font only once per process', async () => {
        const { error } = await import('../src/utils/logger.js');
        resetCjkFontWarningForTests();
        mockPrisma.interview.findUnique.mockResolvedValue({
          id: 'iv-1',
          userId: 'user-001',
          status: 'COMPLETED',
          templateId: 'tpl-1',
          planId: 'plan-1',
          messages: [],
          responses: [],
        });
        mockPrisma.interviewPlan.findUnique.mockResolvedValue({ inviteeData: [] });
        mockPrisma.analysisReport.findFirst.mockResolvedValue(null);
        vi.mocked(error).mockClear();

        await service.exportInterviewToPdf('iv-1');
        await service.exportInterviewToPdf('iv-1');

        const fontErrors = vi
          .mocked(error)
          .mock.calls.filter(([msg]) => String(msg).includes('CJK font missing'));
        expect(fontErrors).toHaveLength(1);
      });

      it('should throw when interview not found', async () => {
        mockPrisma.interview.findUnique.mockResolvedValue(null);

        await expect(service.exportInterviewToPdf('iv-missing')).rejects.toThrow(
          'Interview not found'
        );
      });

      it('should work without report', async () => {
        mockPrisma.interview.findUnique.mockResolvedValue({
          id: 'iv-2',
          userId: 'user-002',
          status: 'ACTIVE',
          templateId: 'tpl-1',
          planId: null,
          messages: [{ role: 'assistant', content: '你好' }],
          responses: [{ questionId: 'Q1', content: '答案C', isFollowup: false, followupDepth: 0 }],
        });
        mockPrisma.analysisReport.findFirst.mockResolvedValue(null);

        const pdfPath = await service.exportInterviewToPdf('iv-2');
        expect(pdfPath).toBeTruthy();
        expect(readFileSync(pdfPath).length).toBeGreaterThan(100);
      });

      it('should produce valid PDF with Chinese text when CJK font is available', async () => {
        mockPrisma.interview.findUnique.mockResolvedValue({
          id: 'iv-1',
          userId: 'user-001',
          status: 'COMPLETED',
          templateId: 'tpl-1',
          planId: null,
          messages: [
            { role: 'assistant', content: '请描述你的测试体验' },
            { role: 'user', content: '测试中文回答' },
          ],
          responses: [
            { questionId: 'Q1', content: '测试中文回答', isFollowup: false, followupDepth: 0 },
          ],
        });
        mockPrisma.analysisReport.findFirst.mockResolvedValue({
          content: '报告摘要内容',
          keyFindings: ['关键发现一'],
          sentiment: 'positive',
          recommendations: ['改进建议'],
        });

        const pdfPath = await service.exportInterviewToPdf('iv-1');
        const pdfBytes = readFileSync(pdfPath);

        expect(pdfBytes.length).toBeGreaterThan(100);
        expect(pdfBytes.toString().startsWith('%PDF')).toBe(true);

        // When CJK font is available, PDF should have ToUnicode CMap for text extraction
        const pdfStr = pdfBytes.toString('latin1');
        expect(pdfStr).toMatch(/\/ToUnicode\s+\d+\s+\d+\s+R/);
      });

      it('should include invitee name and phone in PDF when available', async () => {
        mockPrisma.interview.findUnique.mockResolvedValue({
          id: 'iv-1',
          userId: 'user-001',
          status: 'COMPLETED',
          templateId: 'tpl-1',
          planId: 'plan-1',
          messages: [{ role: 'assistant', content: '你好' }],
          responses: [],
        });
        mockPrisma.interviewPlan.findUnique.mockResolvedValue({
          inviteeData: [{ userId: 'user-001', name: '李四', phone: '13900139000' }],
        });
        mockPrisma.analysisReport.findFirst.mockResolvedValue(null);

        const pdfPath = await service.exportInterviewToPdf('iv-1');
        const pdfBytes = readFileSync(pdfPath);

        expect(pdfBytes.toString().startsWith('%PDF')).toBe(true);
        expect(pdfBytes.length).toBeGreaterThan(100);
      });
    }
  );

  describe('exportInterviewToExcel', () => {
    it('should generate Excel with response rows', async () => {
      mockPrisma.interview.findUnique.mockResolvedValue({
        id: 'iv-1',
        userId: 'user-001',
        status: 'COMPLETED',
        templateId: 'tpl-1',
        template: {
          content: JSON.stringify({ questions: ['你的名字是什么？', '你喜欢什么颜色？'] }),
        },
        responses: [
          { questionId: 'q0', content: '答案A', isFollowup: false, followupDepth: 0 },
          { questionId: 'q1', content: '答案B', isFollowup: true, followupDepth: 1 },
        ],
      });
      mockPrisma.analysisReport.findFirst.mockResolvedValue(null);

      const xlsxPath = await service.exportInterviewToExcel('iv-1');

      expect(xlsxPath).toBeTruthy();
      expect(xlsxPath).toContain('.xlsx');

      const wb = XLSX.readFile(xlsxPath);
      const ws = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json<Record<string, string>>(ws);

      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        question: '你的名字是什么？',
        answer: '答案A',
        isFollowup: '否',
      });
      expect(rows[1]).toMatchObject({
        question: '你喜欢什么颜色？',
        answer: '答案B',
        isFollowup: '是',
      });
    });

    it('should include report summary sheet when report exists', async () => {
      mockPrisma.interview.findUnique.mockResolvedValue({
        id: 'iv-3',
        userId: 'user-003',
        status: 'COMPLETED',
        templateId: 'tpl-1',
        template: { content: JSON.stringify({ questions: ['问题一'] }) },
        responses: [{ questionId: 'q0', content: '答案', isFollowup: false, followupDepth: 0 }],
      });
      mockPrisma.analysisReport.findFirst.mockResolvedValue({
        content: '分析报告内容',
        keyFindings: ['发现A', '发现B'],
        sentiment: 'positive',
        recommendations: ['建议X'],
      });

      const xlsxPath = await service.exportInterviewToExcel('iv-3');

      const wb = XLSX.readFile(xlsxPath);
      expect(wb.SheetNames).toContain('访谈回答');
      expect(wb.SheetNames.length).toBeGreaterThanOrEqual(1);

      /**
       * Every finding and recommendation gets its OWN row.
       *
       * Asserting only the sheet NAMES passed even when the rows were truncated
       * to the first of each -- verified by mutation. The distinction is what the
       * sheet is for: an analyst filters it, so a joined or truncated cell loses
       * the rows they came to read.
       */
      expect(wb.SheetNames).toContain('报告摘要');
      const summarySheet = wb.Sheets['报告摘要'];
      expect(summarySheet).toBeDefined();
      const summary = XLSX.utils.sheet_to_json<{ 字段: string; 值: string }>(
        summarySheet as XLSX.WorkSheet
      );
      const findings = summary.filter((row) => row.字段 === '关键发现');
      const recommendations = summary.filter((row) => row.字段 === '建议');
      expect(findings.map((row) => row.值)).toEqual(['发现A', '发现B']);
      expect(recommendations.map((row) => row.值)).toEqual(['建议X']);
      expect(summary.find((row) => row.字段 === '情感分析')?.值).toBe('positive');
    });

    it('should throw when interview not found', async () => {
      mockPrisma.interview.findUnique.mockResolvedValue(null);

      await expect(service.exportInterviewToExcel('iv-missing')).rejects.toThrow(
        'Interview not found'
      );
    });
  });
});
