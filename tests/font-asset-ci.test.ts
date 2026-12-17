import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/** @test ISSUE-245 @intent PR and master checks must verify checked-out font bytes. */
type Step = {
  uses?: string;
  with?: { lfs?: boolean };
  run?: string;
  if?: string;
  'continue-on-error'?: boolean;
};
type Job = {
  if?: string;
  'continue-on-error'?: boolean;
  permissions?: { contents?: string; [key: string]: unknown };
  steps: Step[];
};

const root = process.cwd();
const workflow = parse(readFileSync(join(root, '.github/workflows/pr.yml'), 'utf8')) as {
  on: { pull_request?: unknown; push?: unknown };
  jobs: Record<string, Job>;
};
const verifier = join(root, 'scripts/verify-font-asset.mjs');
/** The pointer bytes the verifier must reject; written per test, never committed. */
const POINTER_TEXT = `version https://git-lfs.github.com/spec/v1
oid sha256:${'0'.repeat(64)}
size 1
`;

function fontJob(): Job {
  const job = workflow.jobs['font-asset-check'];
  expect(job, 'font-asset-check must exist').toBeDefined();
  return job as Job;
}

describe('font asset CI gate', () => {
  it('runs as a blocking job on PRs and pushes', () => {
    expect(workflow.on).toHaveProperty('pull_request');
    expect(workflow.on).toHaveProperty('push');
    for (const event of [workflow.on.pull_request, workflow.on.push]) {
      expect(event).not.toHaveProperty('paths');
      expect(event).not.toHaveProperty('paths-ignore');
    }
    const job = fontJob();
    expect(job.permissions).toEqual({ contents: 'read' });
    expect(job.if).toBeUndefined();
    expect(job['continue-on-error']).not.toBe(true);
    for (const step of job.steps) {
      expect(step.if).toBeUndefined();
      expect(step['continue-on-error']).not.toBe(true);
    }
  });

  it('checks out LFS bytes and runs the real verifier', () => {
    const steps = fontJob().steps;
    expect(steps.some((s) => s.uses?.startsWith('actions/checkout@') && s.with?.lfs === true)).toBe(
      true
    );
    expect(steps.some((s) => s.uses?.startsWith('actions/setup-node@'))).toBe(true);
    expect(steps.some((s) => s.run?.trim() === 'node scripts/verify-font-asset.mjs')).toBe(true);
  });

  it('rejects a generated LFS pointer through the real verifier', () => {
    const dir = mkdtempSync(join(tmpdir(), 'font-pointer-'));
    try {
      const pointer = join(dir, 'pointer.otf');
      writeFileSync(pointer, POINTER_TEXT);
      const result = spawnSync(process.execPath, [verifier, pointer], { encoding: 'utf8' });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      // Exit code is the contract; do not couple the CI gate to a diagnostic string.
      expect(result.stderr).toContain('FAILED:');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('binds positive verification to the committed LFS object', () => {
    const step = fontJob().steps.find((s) => s.run?.includes('pointer_oid='))?.run;
    expect(step).toContain('font=assets/fonts/NotoSansCJKsc-Regular.otf');
    expect(step).toContain('git show HEAD:$font');
    expect(step).toContain('sha256sum "$font"');
    expect(step).toContain('pointer_oid');
    expect(step).toContain('pointer_size');
    expect(step).toContain('actual_oid');
    expect(step).toContain('actual_size');
  });

  it('rejects non-font bytes as well as LFS pointers', () => {
    const invalid = fontJob().steps.find((s) => s.run?.includes('font-invalid'))?.run;
    expect(invalid).toContain('node scripts/verify-font-asset.mjs "$scratch"');
    expect(invalid).toContain('"$status" -ne 1');
  });

  it('wires the same isolated pointer fixture into CI reverse verification', () => {
    const reverse = fontJob().steps.find((s) =>
      s.run?.includes('verify-font-asset.mjs "$pointer"')
    )?.run;
    expect(reverse).toContain("printf 'version https://git-lfs.github.com/spec/v1");
    expect(reverse).toContain('node scripts/verify-font-asset.mjs "$pointer"');
    expect(reverse).toContain('"$status" -ne 1');
    expect(reverse).toContain('trap ');
  });
});
