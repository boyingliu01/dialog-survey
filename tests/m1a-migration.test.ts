import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const migrationPath =
  'prisma/migrations/20261223000000_m1a_strategy_and_respondent_rating/migration.sql';

describe('M1a migration is additive only (AC-M1-09)', () => {
  it('adds exactly the three nullable columns and one lookup index', () => {
    const sql = fs.readFileSync(migrationPath, 'utf8');
    const withoutComments = sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    const statements = withoutComments
      .split(';')
      .map((statement) => statement.trim())
      .filter(Boolean);

    expect(statements).toHaveLength(4);
    expect(statements[0]).toBe('ALTER TABLE "Response" ADD COLUMN "strategy" INTEGER');
    expect(statements[1]).toBe('ALTER TABLE "Interview" ADD COLUMN "respondentRating" INTEGER');
    expect(statements[2]).toBe(
      'ALTER TABLE "Interview" ADD COLUMN "ratingPromptedAt" TIMESTAMP(3)'
    );
    expect(statements[3]).toBe(
      'CREATE INDEX "Interview_userId_status_ratingPromptedAt_idx" ON "Interview"("userId", "status", "ratingPromptedAt")'
    );
    expect(sql).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE)\b/i);
    expect(sql).not.toMatch(/ALTER COLUMN/i);
  });

  it('declares the fields and index in the Prisma schema', () => {
    const schema = fs.readFileSync('prisma/schema.prisma', 'utf8');
    expect(schema).toContain('strategy     Int?');
    expect(schema).toContain('respondentRating  Int?');
    expect(schema).toContain('ratingPromptedAt  DateTime?');
    expect(schema).toContain('@@index([userId, status, ratingPromptedAt])');
  });
});
