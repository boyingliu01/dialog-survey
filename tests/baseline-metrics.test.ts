import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { PrismaClient } from '../src/utils/prisma-client.js';
import {
  seedV1BaselineFixture,
  seedV1BaselineZeroDenominatorFixture,
} from './fixtures/v1-baseline-fixture.js';
import { createTestPrismaWithPglite } from './helpers/create-test-prisma.js';

const sql = readFileSync('scripts/measure-v1-baseline.sql', 'utf8');

const INTERVIEW_FIELDS = [
  'snapshot_at',
  'total_interviews',
  'started_interviews',
  'completed_started_interviews',
  'platform_completion_rate',
  'completion_rate',
  'average_duration_minutes',
  'invalid_duration_count',
  'invalid_duration_missing_start',
  'invalid_duration_missing_end',
  'invalid_duration_negative',
  'first_message_drop_off_count',
  'first_message_drop_off_rate',
];

const TEMPLATE_FIELDS = [
  'snapshot_at',
  'id',
  'name',
  'status',
  'invalid_json',
  'has_respondent_value',
  'has_host_style',
  'has_consent',
];

const SUMMARY_FIELDS = [
  'snapshot_at',
  'total_templates',
  'invalid_json_count',
  'missing_respondent_value_count',
  'missing_host_style_count',
  'missing_consent_count',
];

interface SqlResult {
  command?: string;
  fields?: Array<{ name: string }>;
  rows?: Array<Record<string, unknown>>;
}

interface MetricsRun {
  selects: SqlResult[];
  before: number;
  after: number;
}

async function runSql(
  seed: ((prisma: PrismaClient) => Promise<void>) | undefined
): Promise<MetricsRun> {
  const { prisma, pglite } = await createTestPrismaWithPglite();
  try {
    if (seed) await seed(prisma);
    const before = Date.now();
    const results = (await pglite.exec(sql)) as SqlResult[];
    const after = Date.now();
    const selects = results.filter((result) => result.command === 'SELECT');
    return { selects, before, after };
  } finally {
    await prisma.$disconnect();
    await pglite.close();
  }
}

function num(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return Number(value);
}

function snapshotTime(value: unknown): number {
  return new Date(value as string | Date).getTime();
}

function assertSnapshotWindow(run: MetricsRun): void {
  const times = run.selects.map((select) => snapshotTime(select.rows?.[0]?.['snapshot_at']));
  expect(times[0]).toBe(times[1]);
  expect(times[0]).toBe(times[2]);
  expect(times[0]).toBeGreaterThanOrEqual(run.before);
  expect(times[0]).toBeLessThanOrEqual(run.after);
}

describe('1.x baseline metrics SQL', () => {
  it('returns three ordered result sets with the expected fields', async () => {
    const run = await runSql(seedV1BaselineFixture);
    expect(run.selects).toHaveLength(3);
    expect(run.selects[0]?.fields?.map((field) => field.name)).toEqual(INTERVIEW_FIELDS);
    expect(run.selects[1]?.fields?.map((field) => field.name)).toEqual(TEMPLATE_FIELDS);
    expect(run.selects[2]?.fields?.map((field) => field.name)).toEqual(SUMMARY_FIELDS);
    assertSnapshotWindow(run);
  });

  it('computes interview metrics with the documented denominators and invalid-duration rules', async () => {
    const run = await runSql(seedV1BaselineFixture);
    const row = run.selects[0]?.rows?.[0] ?? {};
    expect(num(row['total_interviews'])).toBe(11);
    expect(num(row['started_interviews'])).toBe(9);
    expect(num(row['completed_started_interviews'])).toBe(4);
    expect(num(row['platform_completion_rate'])).toBe(0.4545);
    expect(num(row['completion_rate'])).toBe(0.4444);
    expect(num(row['average_duration_minutes'])).toBe(15.0);
    expect(num(row['invalid_duration_count'])).toBe(3);
    expect(num(row['invalid_duration_missing_start'])).toBe(1);
    expect(num(row['invalid_duration_missing_end'])).toBe(1);
    expect(num(row['invalid_duration_negative'])).toBe(1);
    expect(num(row['first_message_drop_off_count'])).toBe(2);
    expect(num(row['first_message_drop_off_rate'])).toBe(0.2222);
  });

  it('lists templates in id order with JSON/trim rules and summary counts', async () => {
    const run = await runSql(seedV1BaselineFixture);
    const inventory = run.selects[1]?.rows ?? [];
    expect(inventory.map((row) => row['id'])).toEqual([
      'tpl-01-valid',
      'tpl-02-missing',
      'tpl-03-empty',
      'tpl-04-wrong',
      'tpl-05-invalid',
      'tpl-06-vtab',
      'tpl-07-nbsp',
      'tpl-08-vliteral',
    ]);
    const byId = Object.fromEntries(inventory.map((row) => [row['id'], row]));
    expect(byId['tpl-01-valid']?.['invalid_json']).toBe(false);
    expect(byId['tpl-01-valid']?.['has_respondent_value']).toBe(true);
    expect(byId['tpl-01-valid']?.['has_host_style']).toBe(true);
    expect(byId['tpl-01-valid']?.['has_consent']).toBe(true);
    expect(byId['tpl-05-invalid']?.['invalid_json']).toBe(true);
    expect(byId['tpl-05-invalid']?.['has_respondent_value']).toBe(false);
    expect(byId['tpl-06-vtab']?.['has_respondent_value']).toBe(false);
    expect(byId['tpl-06-vtab']?.['has_host_style']).toBe(false);
    expect(byId['tpl-06-vtab']?.['has_consent']).toBe(false);
    expect(byId['tpl-07-nbsp']?.['has_respondent_value']).toBe(true);
    expect(byId['tpl-07-nbsp']?.['has_host_style']).toBe(true);
    expect(byId['tpl-07-nbsp']?.['has_consent']).toBe(true);
    expect(byId['tpl-08-vliteral']?.['has_respondent_value']).toBe(true);
    expect(byId['tpl-08-vliteral']?.['has_host_style']).toBe(true);
    expect(byId['tpl-08-vliteral']?.['has_consent']).toBe(true);

    const summary = run.selects[2]?.rows?.[0] ?? {};
    expect(num(summary['total_templates'])).toBe(8);
    expect(num(summary['invalid_json_count'])).toBe(1);
    expect(num(summary['missing_respondent_value_count'])).toBe(5);
    expect(num(summary['missing_host_style_count'])).toBe(5);
    expect(num(summary['missing_consent_count'])).toBe(5);
  });

  it('returns NULL for zero started-based denominators', async () => {
    const run = await runSql(seedV1BaselineZeroDenominatorFixture);
    const row = run.selects[0]?.rows?.[0] ?? {};
    expect(num(row['total_interviews'])).toBe(1);
    expect(num(row['started_interviews'])).toBe(0);
    expect(num(row['completed_started_interviews'])).toBe(0);
    expect(num(row['platform_completion_rate'])).toBe(0);
    expect(row['completion_rate']).toBeNull();
    expect(row['average_duration_minutes']).toBeNull();
    expect(num(row['invalid_duration_count'])).toBe(0);
    expect(num(row['first_message_drop_off_count'])).toBe(0);
    expect(row['first_message_drop_off_rate']).toBeNull();
    const summary = run.selects[2]?.rows?.[0] ?? {};
    expect(num(summary['total_templates'])).toBe(1);
    expect(num(summary['missing_respondent_value_count'])).toBe(0);
  });

  it('returns NULL for every denominator on an empty database', async () => {
    const run = await runSql(undefined);
    const row = run.selects[0]?.rows?.[0] ?? {};
    expect(num(row['total_interviews'])).toBe(0);
    expect(num(row['started_interviews'])).toBe(0);
    expect(row['platform_completion_rate']).toBeNull();
    expect(row['completion_rate']).toBeNull();
    expect(row['average_duration_minutes']).toBeNull();
    expect(row['first_message_drop_off_rate']).toBeNull();
    expect(run.selects[1]?.rows).toEqual([]);
    const summary = run.selects[2]?.rows?.[0] ?? {};
    expect(num(summary['total_templates'])).toBe(0);
    expect(num(summary['invalid_json_count'])).toBe(0);
  });
});
