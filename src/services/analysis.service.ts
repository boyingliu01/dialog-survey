import { error, info } from '../utils/logger.js';
import type { BatchAnalysisReport } from '../utils/prisma-client.js';
import type { Prisma, PrismaClient } from '../utils/prisma-client.js';
import { anonymizeReportFields } from '../utils/report-anonymizer.js';
import { buildQuestionMap as buildQuestionMapShared } from '../utils/template-content.js';
import { sharedUserLock } from '../utils/user-lock.js';
import { recordAnalysisFailure } from './dead-letter.service.js';
import {
  type Report,
  type ReportWithDimensions,
  createEmptyDimensionReport,
  generateReport,
  generateReportWithDimensions,
} from './report.service.js';

export interface AnalysisResult {
  interviewId: string;
  report: Report;
  metrics: StatisticalMetrics;
}

export interface StatisticalMetrics {
  totalResponses: number;
  avgResponseLength: number;
  followupDepth: number;
  completionRate: number;
  sentiment: string;
  topicCoverage: string[];
}

export interface ClusterAnalysis {
  clusterId: string;
  name: string;
  memberCount: number;
  avgSentiment: string;
  keyThemes: string[];
  representativeViewpoints: string[];
}

export type CreateBatchReportResult =
  | { kind: 'created'; report: BatchAnalysisReport }
  | { kind: 'conflict'; existingId: string }
  | { kind: 'no-completed' }
  | { kind: 'plan-not-found' };

/**
 * The `analysisReport.create` payload.
 *
 * Dimension fields are added CONDITIONALLY on purpose: an empty tag list must
 * be absent from the row, not stored as `[]`. Writing an empty array would make
 * an un-enriched report look like one whose tagging pass ran and found nothing.
 */
function reportRowData(
  interviewId: string,
  report: Report,
  dimensions: ReportWithDimensions
): Prisma.AnalysisReportUncheckedCreateInput {
  const optional: Partial<Prisma.AnalysisReportUncheckedCreateInput> = {};
  if (dimensions.dimensionTags?.length) optional.dimensionTags = dimensions.dimensionTags;
  if (dimensions.emergentTags?.length) optional.emergentTags = dimensions.emergentTags;
  return {
    interviewId,
    content: report.content,
    keyFindings: report.keyFindings,
    sentiment: report.sentiment,
    recommendations: report.recommendations,
    ...optional,
  };
}

/**
 * Sentiment word lists.
 *
 * Deliberately small and literal: this is a keyword tally, not a classifier, and
 * its output only feeds a coarse positive/neutral/negative field. Each word
 * scores once no matter how often it appears, so a long answer cannot dominate
 * merely by being long.
 */
const POSITIVE_WORDS = ['好', '喜欢', '优秀', '满意', '棒', '感谢', 'great', 'good', 'excellent'];
const NEGATIVE_WORDS = ['差', '不好', '失望', '糟糕', 'bad', 'poor', 'terrible'];

/** How many distinct words from `words` appear anywhere in `text`. */
function wordScore(text: string, words: readonly string[]): number {
  let hits = 0;
  for (const word of words) {
    if (text.includes(word)) hits += 1;
  }
  return hits;
}

export class AnalysisService {
  private readonly _prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this._prisma = prisma;
  }

  async analyzeInterview(interviewId: string): Promise<AnalysisResult> {
    const initial = await this._prisma.interview.findUnique({
      where: { id: interviewId },
      select: { userId: true, status: true },
    });
    if (!initial) throw new Error('Interview not found');
    if (initial.status === 'WITHDRAWN') throw new Error('Interview has been withdrawn');
    return sharedUserLock.run(initial.userId, () => this.analyzeInterviewLocked(interviewId));
  }

  private async analyzeInterviewLocked(interviewId: string): Promise<AnalysisResult> {
    const interview = await this._prisma.interview.findUnique({
      where: { id: interviewId },
      include: { responses: true, messages: true, template: true },
    });

    if (!interview) {
      throw new Error('Interview not found');
    }
    if (interview.status === 'WITHDRAWN') {
      throw new Error('Interview has been withdrawn');
    }

    // Build question map from template content: "q0" → actual question text
    const questionMap = this.buildQuestionMap(interview.template?.content);
    const topic = interview.template?.name || interview.templateId;

    const qaPairs = interview.responses.map((r) => ({
      question: questionMap[r.questionId] || r.questionId,
      answer: r.content,
    }));

    info('Starting interview analysis', { interviewId, topic, qaCount: qaPairs.length });

    const report = await generateReport(interviewId, topic, qaPairs, this._prisma);

    const metrics = this.calculateMetrics(interview.responses);

    const dimResult = await this.runDimensionAnalysis(
      interviewId,
      topic,
      qaPairs,
      interview.templateId
    );

    const safeReport = anonymizeReportFields(report);
    const safeDimResult = anonymizeReportFields(dimResult);
    await this.replaceStoredReport(interviewId, safeReport, safeDimResult);

    info('Analysis completed successfully', {
      interviewId,
      sentiment: report.sentiment,
      keyFindingsCount: report.keyFindings.length,
      recommendationsCount: report.recommendations.length,
    });

    return { interviewId, report: safeReport, metrics };
  }

  /**
   * Replace whatever report this interview had stored.
   *
   * Delete-then-create, not upsert: an interview must end up with exactly ONE
   * report, and an upsert keyed on a partial unique index silently keeps a
   * stale row when the constraint does not cover the new combination. The two
   * writes are separate statements on purpose — see `analysisReport`'s schema
   * for why there is no cascade that would make the delete redundant.
   */
  private async replaceStoredReport(
    interviewId: string,
    report: Report,
    dimResult: ReportWithDimensions
  ): Promise<void> {
    const safeReport = anonymizeReportFields(report);
    const safeDimensions = anonymizeReportFields(dimResult);
    const deleted = await this._prisma.analysisReport.deleteMany({ where: { interviewId } });
    info('Deleted old analysis reports', { interviewId, count: deleted.count });
    await this._prisma.analysisReport.create({
      data: reportRowData(interviewId, safeReport, safeDimensions),
    });
  }

  /**
   * Run the dimension-tagging pass when the interview's template defines
   * dimensions.
   *
   * This is an enrichment step, not a requirement: a template without
   * dimensions, an unconfigured LLM, or a failing call all fall back to the
   * empty dimension report so the base analysis still completes. A real failure
   * is recorded for the dead-letter queue instead of being swallowed.
   */
  private async runDimensionAnalysis(
    interviewId: string,
    topic: string,
    qaPairs: Array<{ question: string; answer: string }>,
    templateId: string
  ): Promise<ReportWithDimensions> {
    try {
      const template = await this._prisma.template.findUnique({
        where: { id: templateId },
      });
      if (!template?.dimensions) return createEmptyDimensionReport(interviewId);

      const { OpenAICompatibleLLM } = await import('../integrations/llm/openai-compatible.js');
      const llm = OpenAICompatibleLLM.fromEnv();
      const dimResult = await generateReportWithDimensions(
        interviewId,
        topic,
        qaPairs,
        JSON.stringify(template.dimensions),
        llm
      );
      return anonymizeReportFields(dimResult);
    } catch (e) {
      error('Dimension analysis failed', {
        interviewId,
        error: e instanceof Error ? e.message : String(e),
      });
      await recordAnalysisFailure(
        this._prisma,
        interviewId,
        'DIMENSION_ANALYSIS_FAILED',
        e instanceof Error ? e.message : String(e)
      );
      return createEmptyDimensionReport(interviewId);
    }
  }

  async batchAnalyze(planId: string): Promise<AnalysisResult[]> {
    const interviews = await this._prisma.interview.findMany({
      where: { planId, status: 'COMPLETED' },
    });

    info('Batch analyzing interviews', { planId, count: interviews.length });

    const results: AnalysisResult[] = [];
    for (const interview of interviews) {
      try {
        const result = await this.analyzeInterview(interview.id);
        results.push(result);
      } catch (e) {
        info('Failed to analyze interview', {
          interviewId: interview.id,
          error: e,
        });
      }
    }

    return results;
  }

  calculateMetrics(
    responses: Array<{ content: string; followupDepth: number }>
  ): StatisticalMetrics {
    const totalResponses = responses.length;
    const avgResponseLength =
      totalResponses > 0
        ? responses.reduce((sum, r) => sum + r.content.length, 0) / totalResponses
        : 0;
    const followupDepth = Math.max(...responses.map((r) => r.followupDepth), 0);
    const completionRate = totalResponses > 0 ? 1 : 0;

    const sentiment = this.analyzeSentiment(responses.map((r) => r.content));

    return {
      totalResponses,
      avgResponseLength: Math.round(avgResponseLength),
      followupDepth,
      completionRate,
      sentiment,
      topicCoverage: this.extractTopics(responses.map((r) => r.content)),
    };
  }

  private analyzeSentiment(contents: string[]): string {
    const text = contents.join('').toLowerCase();
    const score = wordScore(text, POSITIVE_WORDS) - wordScore(text, NEGATIVE_WORDS);
    if (score > 0) return 'positive';
    if (score < 0) return 'negative';
    return 'neutral';
  }

  private extractTopics(contents: string[]): string[] {
    const topics = new Set<string>();
    const keywords = ['产品', '功能', '体验', '服务', '价格', '质量', '技术', '团队', '市场'];

    const text = contents.join('');

    for (const keyword of keywords) {
      if (text.includes(keyword)) {
        topics.add(keyword);
      }
    }

    return Array.from(topics);
  }

  private buildQuestionMap(contentJson: string | null | undefined): Record<string, string> {
    return buildQuestionMapShared(contentJson);
  }

  async compareClusters(clusterIds: string[]): Promise<ClusterAnalysis[]> {
    const clusters: ClusterAnalysis[] = [];

    for (const clusterId of clusterIds) {
      const interviews = await this._prisma.interview.findMany({
        where: { planId: clusterId },
        include: { responses: true },
      });

      if (interviews.length === 0) continue;

      const allContent = interviews.flatMap((i) => i.responses.map((r) => r.content));
      const sentiments = allContent.map((c) => this.analyzeSentiment([c]));

      const avgSentiment =
        sentiments.filter((s) => s === 'positive').length >
        sentiments.filter((s) => s === 'negative').length
          ? 'positive'
          : 'neutral';

      clusters.push({
        clusterId,
        name: `Cluster ${clusterId}`,
        memberCount: interviews.length,
        avgSentiment,
        keyThemes: this.extractTopics(allContent),
        representativeViewpoints: allContent.slice(0, 3),
      });
    }

    return clusters;
  }

  async getReportByInterviewId(interviewId: string) {
    return this._prisma.analysisReport.findFirst({
      where: { interviewId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        interviewId: true,
        content: true,
        keyFindings: true,
        sentiment: true,
        recommendations: true,
        dimensionTags: true,
        emergentTags: true,
        createdAt: true,
      },
    });
  }

  async createBatchReportIfEligible(planId: string): Promise<CreateBatchReportResult> {
    const existing = await this._prisma.batchAnalysisReport.findFirst({
      where: { planId, status: 'RUNNING' },
      select: { id: true },
    });
    if (existing) {
      return { kind: 'conflict', existingId: existing.id };
    }

    const completed = await this._prisma.interview.findFirst({
      where: { planId, status: 'COMPLETED' },
      select: { id: true },
    });
    if (!completed) {
      return { kind: 'no-completed' };
    }

    const plan = await this._prisma.interviewPlan.findUnique({
      where: { id: planId },
      select: { templateId: true },
    });
    if (!plan) {
      return { kind: 'plan-not-found' };
    }

    const report = await this._prisma.batchAnalysisReport.create({
      data: {
        planId,
        templateId: plan.templateId,
        type: 'SUMMARY',
        status: 'PENDING',
        content: '',
        metrics: {},
        topics: {},
        emergents: [],
      },
    });
    return { kind: 'created', report };
  }

  async getBatchReportById(id: string): Promise<BatchAnalysisReport | null> {
    return this._prisma.batchAnalysisReport.findUnique({
      where: { id },
    });
  }

  async findRecentReports(limit: number) {
    return this._prisma.analysisReport.findMany({
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true,
        interviewId: true,
        content: true,
        keyFindings: true,
        sentiment: true,
        recommendations: true,
        dimensionTags: true,
        emergentTags: true,
        createdAt: true,
        interview: { select: { id: true, userId: true, status: true } },
      },
    });
  }
}
