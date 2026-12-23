import { anonymizePII } from './pii-anonymizer.js';

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return (
    Boolean(value) && typeof value === 'object' && !(value instanceof Date) && !Array.isArray(value)
  );
}

function anonymizeObject(value: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    output[key] = anonymizeExportData(item);
  }
  return output;
}

/**
 * Recursively anonymize only string VALUES of a DB-derived export structure.
 * Keys, array ordering, numbers/booleans/null and Date instances are untouched,
 * so layout and non-PII semantics survive.
 */
export function anonymizeExportData<T>(value: T): T {
  if (typeof value === 'string') return anonymizePII(value) as T;
  if (Array.isArray(value)) return value.map((item) => anonymizeExportData(item)) as T;
  if (isRecordValue(value)) return anonymizeObject(value) as T;
  return value;
}
