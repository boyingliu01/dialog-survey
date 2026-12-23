import { anonymizePII } from './pii-anonymizer.js';

interface DimensionTagShape {
  dimensionId?: unknown;
  label?: unknown;
  quotes?: unknown;
  [key: string]: unknown;
}

interface ReportShape {
  content?: unknown;
  keyFindings?: unknown;
  recommendations?: unknown;
  emergentTags?: unknown;
  sentiment?: unknown;
  dimensionTags?: unknown;
  [key: string]: unknown;
}

function anonymizeStringArray(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((item) => (typeof item === 'string' ? anonymizePII(item) : item));
}

function anonymizeStringField(obj: Record<string, unknown>, key: string): void {
  const value = obj[key];
  if (typeof value === 'string') obj[key] = anonymizePII(value);
}

function anonymizeDimensionTag(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const tag = { ...(raw as DimensionTagShape) };
  anonymizeStringField(tag, 'dimensionId');
  anonymizeStringField(tag, 'label');
  tag.quotes = anonymizeStringArray(tag.quotes);
  return tag;
}

function anonymizeDimensionTags(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map(anonymizeDimensionTag);
}

/**
 * Anonymize every free-text AnalysisReport field at the persistence boundary.
 * Structural fields and unknown keys are preserved unchanged.
 */
export function anonymizeReportFields<T extends object>(report: T): T {
  const source = report as ReportShape;
  const output: ReportShape = { ...source };
  if (typeof source.content === 'string') output.content = anonymizePII(source.content);
  if (typeof source.sentiment === 'string') output.sentiment = anonymizePII(source.sentiment);
  output.keyFindings = anonymizeStringArray(source.keyFindings);
  output.recommendations = anonymizeStringArray(source.recommendations);
  output.emergentTags = anonymizeStringArray(source.emergentTags);
  output.dimensionTags = anonymizeDimensionTags(source.dimensionTags);
  return output as T;
}
