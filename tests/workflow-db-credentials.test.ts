import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const workflows = [
  '.github/workflows/loadtest.yml',
  '.github/workflows/pr.yml',
  '.github/workflows/spike-prisma7.yml',
];

describe('workflow PostgreSQL credentials', () => {
  it('does not commit reusable literal database passwords', () => {
    for (const path of workflows) {
      const yaml = readFileSync(path, 'utf8');
      expect(yaml).not.toMatch(/POSTGRES_PASSWORD:\s+(?:loadtest|drill|test)\b/);
      expect(yaml).not.toMatch(/postgres(?:ql)?:\/\/[^\s:$]+:(?:loadtest|drill|test)@/);
    }
  });

  it('keeps ephemeral PostgreSQL ports on the runner-local published port', () => {
    for (const path of workflows) {
      const yaml = readFileSync(path, 'utf8');
      expect(yaml, path).toMatch(/ports:\s*\n\s+- 5432:5432/);
    }
  });

  it('derives each ephemeral service password from the workflow run', () => {
    for (const path of workflows) {
      const yaml = readFileSync(path, 'utf8');
      expect(yaml).toContain('POSTGRES_PASSWORD: ${{ github.run_id }}-${{ github.run_attempt }}');
      expect(yaml).toMatch(
        /postgres(?:ql)?:\/\/[^\s:$]+:\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}@/
      );
    }
  });
});
