import fs from 'node:fs';
import path from 'node:path';
import { OpenAICompatibleLLM } from '../integrations/llm/openai-compatible.js';
import { error, info } from '../utils/logger.js';
import type { PrismaClient } from '../utils/prisma-client.js';
import { anonymizeReportFields } from '../utils/report-anonymizer.js';
import { withRetry } from '../utils/retry.js';
import { GeneratedArtifactService } from './artifact-registry.service.js';
import { promptService } from './prompt.service.js';

export interface Report {
  interviewId: string;
  content: string;
  keyFindings: string[];
  sentiment: string;
  recommendations: string[];
  generatedAt: Date;
  usedLLM?: boolean;
}

export interface ReportWithDimensions extends Report {
  dimensionTags?: Array<{
    dimensionId: string;
    label: string;
    sentiment: 'positive' | 'negative' | 'neutral';
    quotes: string[];
  }>;
  emergentTags?: string[];
}

/**
 * Empty dimension report for an interview — the placeholder used before the LLM
 * runs and the value returned when dimension analysis fails, so a caller always
 * gets a renderable shape instead of an undefined result.
 */
export function createEmptyDimensionReport(interviewId: string): ReportWithDimensions {
  return {
    interviewId,
    content: '',
    keyFindings: [],
    sentiment: '',
    recommendations: [],
    generatedAt: new Date(),
    dimensionTags: [],
    emergentTags: [],
  };
}

export async function generateReport(
  interviewId: string,
  topic: string,
  qaPairs: Array<{ question: string; answer: string }>,
  prisma?: PrismaClient
): Promise<Report> {
  info('Generating report', { interviewId, qaCount: qaPairs.length });

  try {
    const content = await requestReportContent(topic, qaPairs);
    if (!content) {
      error('LLM returned empty content, using fallback', { interviewId });
      return degradedReport(interviewId, topic, qaPairs);
    }
    return await finalizeReport(interviewId, content, prisma);
  } catch (e) {
    const errorMsg = e instanceof Error ? e.message : 'Unknown error';
    error('LLM report generation FAILED, using fallback', { interviewId, error: errorMsg });
    return degradedReport(interviewId, topic, qaPairs);
  }
}

/**
 * Ask the model for the report body, answering `null` when it returned nothing.
 *
 * `null` rather than the content because "the model answered with an empty
 * string" and "the model threw" are different events that share one outcome —
 * the caller has to treat both as degraded, and a falsy string makes that
 * accidental rather than stated.
 */
async function requestReportContent(
  topic: string,
  qaPairs: Array<{ question: string; answer: string }>
): Promise<string | null> {
  const qaText = qaPairs.map((qa) => `Q: ${qa.question}\nA: ${qa.answer}`).join('\n\n');
  const prompt = promptService.render('generateReport', { topic, qaPairs: qaText });

  const response = await withRetry(() =>
    OpenAICompatibleLLM.fromEnv().chat({
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 3000,
    })
  );

  const content = response.content;
  return content && content.trim().length > 0 ? content : null;
}

/**
 * Build, persist and log a report from a model response that arrived.
 *
 * Parsing happens once, and the counts in the log come from the parsed result
 * rather than a second pass over the text — so the log cannot disagree with what
 * was stored.
 */
async function finalizeReport(
  interviewId: string,
  content: string,
  prisma?: PrismaClient
): Promise<Report> {
  const parsed = parseReportContent(content);
  const report: Report = anonymizeReportFields<Report>({
    interviewId,
    content,
    keyFindings: parsed.keyFindings,
    sentiment: parsed.sentiment,
    recommendations: parsed.recommendations,
    generatedAt: new Date(),
    usedLLM: true,
  });

  info('LLM report generated successfully', {
    interviewId,
    contentLength: content.length,
    keyFindingsCount: parsed.keyFindings.length,
    recommendationsCount: parsed.recommendations.length,
  });

  // A write failure must not discard a report the model already produced. The
  // report row is also stored in the database by `analyzeInterview`, so losing
  // the Markdown copy degrades the export but not the analysis — whereas
  // throwing here would fail the whole turn after the expensive part succeeded.
  try {
    await saveReport(report, prisma);
  } catch (e) {
    error('Report file write failed, keeping the report in memory', {
      interviewId,
      error: e instanceof Error ? e.message : String(e),
    });
  }
  return report;
}

/**
 * The no-model path.
 *
 * `usedLLM: false` is stamped HERE for both causes, deliberately. The empty-body
 * path used to return the bare fallback, so a model answering with an empty body
 * produced `usedLLM: undefined` while a model that threw produced `false` — two
 * spellings of "degraded" for one outcome, and a caller checking `=== false`
 * missed half the outages.
 */
function degradedReport(
  interviewId: string,
  topic: string,
  qaPairs: Array<{ question: string; answer: string }>
): Report {
  const fallback = createFallbackReport(interviewId, topic, qaPairs);
  fallback.usedLLM = false;
  return anonymizeReportFields(fallback);
}

/** First regex that matches, so a stricter pattern can be tried before a looser one. */
function firstMatch(text: string, patterns: readonly RegExp[]): RegExpMatchArray | null {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return match;
  }
  return null;
}

/** Capture group 1 of the first matching pattern, or undefined. */
function captureAfter(text: string, patterns: readonly RegExp[]): string | undefined {
  return firstMatch(text, patterns)?.[1];
}

function parseReportContent(content: string): {
  keyFindings: string[];
  sentiment: string;
  recommendations: string[];
} {
  // Each section accepts both "### 1. 关键发现" (Markdown header) and "关键发现:"
  // forms, and the bullet extraction is shared, so the only per-section facts
  // are the two patterns and how the captured text becomes the stored value.
  //
  // The lookahead must stop at ANY Markdown heading, not just one containing
  // "建议". With `### .*建议` alone, a document whose sections render as
  // "### 2. 情感分析" was not a stop point, so the findings capture ran past it
  // and swallowed the next header -- "### 2." itself became a bullet item.
  //
  // End-of-section is `(?![\s\S])`, not `$`: these patterns carry the `m` flag
  // (needed for `^#{1,6}`), and under `m` a bare `$` means "end of ANY line", so
  // it fired after the first bullet and truncated every multi-line section to a
  // single item. `(?![\s\S])` is the only spelling that means "end of input".
  const findings = captureAfter(content, [
    /[##\s]*关键发现[:：]?\s*\n?([\s\S]*?)(?=情感分析|行动建议|^#{1,6}\s|(?![\s\S]))/im,
    /关键发现[\s:：]*([\s\S]*?)(?=情感分析|行动建议|^#{1,6}\s|(?![\s\S]))/im,
  ]);
  const sentiment = captureAfter(content, [
    /情感分析[:：]\s*([\u4e00-\u9fa5]+)/i,
    /情感分析[\s\S]*?(积极|正面|negative|positive|消极|负面|negative|neutral|中立|neutral)/i,
  ]);
  const recommendations = captureAfter(content, [
    /行动建议[:：]?\s*\n?([\s\S]*?)(?=总结|$)/i,
    /行动建议[\s\S]*?([\s\S]*)/i,
  ]);

  return {
    keyFindings: findings === undefined ? [] : extractBulletLines(findings),
    sentiment: sentiment === undefined ? 'neutral' : normaliseSentiment(sentiment),
    recommendations: recommendations === undefined ? [] : extractBulletLines(recommendations),
  };
}

/** Strip Markdown emphasis, code spans, HTML tags and table pipes from a line. */
function cleanText(text: string): string {
  return text
    .replace(/^#+\s*/, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\*(.+?)\*/g, '$1')
    .replace(/`(.+?)`/g, '$1')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/\|/g, ' ')
    .replace(/^[-=]{3,}$/, '')
    .replace(/^\s*[-*+]\s*$/, '')
    .trim();
}

/** True for lines that carry no content: blank, table rules, separators. */
function isTableOrFormatting(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return true;
  if (/^[-=|:\s]+$/.test(trimmed)) return true;
  if (/^\|?[\s-|:]+\|?$/.test(trimmed)) return true;
  return false;
}

/**
 * Turn a captured Markdown block into clean bullet items, capped at five.
 *
 * Shared by the key-findings and recommendations sections, whose parsing rules
 * were duplicated verbatim.
 */
function extractBulletLines(block: string): string[] {
  return block
    .split(/[\n]+/)
    .map((line) =>
      line
        .replace(/^[-*•]\s*/, '')
        .replace(/^\d+\.\s*/, '')
        .trim()
    )
    .map(cleanText)
    .filter((line) => line.length > 0 && !isTableOrFormatting(line))
    .slice(0, 5);
}

/**
 * Wordings an LLM has used for each sentiment, checked in order.
 *
 * A table rather than a chain of `||`: the order is the precedence (a phrase
 * carrying both positive and negative wording resolves positive, as before), and
 * a new synonym becomes a row instead of another `||`.
 */
const SENTIMENT_SYNONYMS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['positive', ['积极', '正面', 'positive']],
  ['negative', ['消极', '负面', 'negative']],
];

/**
 * Map the wording an LLM used for sentiment onto the three stored values.
 *
 * Anything unrecognised is neutral rather than a guess, so a novel phrasing does
 * not silently become a positive review.
 */
function normaliseSentiment(raw: string): string {
  const value = raw.trim().toLowerCase();
  const match = SENTIMENT_SYNONYMS.find(([, words]) => words.some((w) => value.includes(w)));
  return match ? match[0] : 'neutral';
}

function createFallbackReport(
  interviewId: string,
  topic: string,
  qaPairs: Array<{ question: string; answer: string }>
): Report {
  return {
    interviewId,
    content: `# 访谈报告\n\n主题: ${topic}\n\n问答记录:\n${qaPairs.map((qa) => `Q: ${qa.question}\nA: ${qa.answer}`).join('\n\n')}`,
    keyFindings: qaPairs.map((qa) => qa.answer.substring(0, 50)),
    sentiment: 'neutral',
    recommendations: ['建议进行更深入的后续访谈'],
    generatedAt: new Date(),
  };
}

/**
 * Create the directory and write the file, logging and re-throwing on failure.
 *
 * Logged here rather than in `saveReport` so the caller-facing function stays a
 * sequence of statements — Gate 3's ratchet holds a recorded baseline of CCN 2
 * for it, and a try/catch in the body would raise that. Re-thrown so the caller
 * still decides whether a lost Markdown copy is fatal (it is not: the report row
 * is already in the database).
 */
function writeReportOrThrow(reportsDir: string, filepath: string, content: string): void {
  try {
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(filepath, content);
  } catch (e) {
    logWriteFailure(filepath, e);
    throw e;
  }
}

/** Report a failed write at `error` level, naming the path the caller lost. */
function logWriteFailure(filepath: string, e: unknown): void {
  error('Failed to write report file', {
    filepath,
    error: e instanceof Error ? e.message : String(e),
  });
}

/**
 * Write the Markdown copy of a report.
 *
 * Throws on failure — the callers catch it and keep the report in memory (see
 * `finalizeReport`), because a report the model already produced must not be
 * discarded over an unwritable directory. The throw is kept rather than
 * swallowed here so the caller can log the real error and decide.
 */
async function saveReport(report: Report, prisma?: PrismaClient): Promise<string> {
  const safe = anonymizeReportFields(report);
  return prisma ? writeRegisteredReport(safe, prisma) : writeLegacyReport(safe);
}

async function writeRegisteredReport(safe: Report, prisma: PrismaClient): Promise<string> {
  const artifacts = new GeneratedArtifactService(prisma);
  const written = await artifacts.writeArtifact({
    interviewId: safe.interviewId,
    kind: 'report_md',
    ext: 'md',
    content: safe.content,
  });
  info('Report saved', { filepath: written.path });
  return written.path;
}

function writeLegacyReport(safe: Report): string {
  const reportsDir = process.env['REPORTS_DIR'] || './reports';
  const filename = `${safe.interviewId}_${Date.now()}.md`;
  const filepath = path.join(reportsDir, filename);

  writeReportOrThrow(reportsDir, filepath, safe.content);
  info('Report saved', { filepath });
  return filepath;
}

export async function generateReportWithDimensions(
  interviewId: string,
  _topic: string,
  qaPairs: Array<{ question: string; answer: string }>,
  dimensionsJson: string | null,
  llm: OpenAICompatibleLLM
): Promise<ReportWithDimensions> {
  const qaText = qaPairs.map((qa) => `Q: ${qa.question}\nA: ${qa.answer}`).join('\n\n');

  const prompt = promptService.render('analyzeWithDimensions', {
    dimensions: dimensionsJson || '[No preset dimensions]',
    qaPairs: qaText,
  });

  try {
    const response = await withRetry(() =>
      llm.chat({
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 2000,
        temperature: 0.1,
      })
    );

    const parsed = parseDimensionAnalysis(response.content);

    return {
      interviewId,
      content: response.content,
      keyFindings: [],
      sentiment: '',
      recommendations: [],
      generatedAt: new Date(),
      ...parsed,
    };
  } catch (e) {
    info('Dimension analysis failed', {
      interviewId,
      error: (e as Error).message,
    });
    return createEmptyDimensionReport(interviewId);
  }
}

/** One dimension the analysis attached to the interview. */
type DimensionTag = NonNullable<ReportWithDimensions['dimensionTags']>[number];

/** The empty dimension report, shared by every bail-out path. */
const EMPTY_DIMENSION_TAGS = { dimensionTags: [] as DimensionTag[], emergentTags: [] as string[] };

/** Parse the model's JSON, tolerating the fences it likes to wrap it in. */
function parseJsonBlock(content: string): unknown {
  return JSON.parse(
    content
      .replace(/```json\n?/g, '')
      .replace(/```\n?/g, '')
      .trim()
  );
}

/** Read an array field, defaulting to empty when the model omitted or mistyped it. */
function arrayField<T>(source: Record<string, unknown>, key: string): T[] {
  const value = source[key];
  return Array.isArray(value) ? (value as T[]) : [];
}

function parseDimensionAnalysis(
  content: string
): Pick<ReportWithDimensions, 'dimensionTags' | 'emergentTags'> {
  let parsed: unknown;
  try {
    parsed = parseJsonBlock(content);
  } catch {
    return { ...EMPTY_DIMENSION_TAGS };
  }
  if (typeof parsed !== 'object' || parsed === null) return { ...EMPTY_DIMENSION_TAGS };

  const source = parsed as Record<string, unknown>;
  return {
    dimensionTags: arrayField<DimensionTag>(source, 'dimensionTags'),
    emergentTags: arrayField<string>(source, 'emergentTags'),
  };
}
