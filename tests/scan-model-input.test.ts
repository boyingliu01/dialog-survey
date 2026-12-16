import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

/** @test ISSUE-247 @intent An unavailable or failing scanner never clears model input. */
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scan(scannerExit?: number) {
  const dir = mkdtempSync(join(tmpdir(), 'model-input-'));
  dirs.push(dir);
  const input = join(dir, 'input.txt');
  writeFileSync(input, 'review material');
  // Stub only the external process so this test does not require gitleaks on PATH.
  if (scannerExit !== undefined) {
    const executable = join(dir, 'gitleaks');
    writeFileSync(
      executable,
      `#!/bin/bash\nif [[ ${scannerExit} != 3 ]]; then\n  while [[ $# -gt 0 ]]; do\n    if [[ "$1" == --report-path ]]; then printf '[]' > "$2"; shift; fi\n    shift\n  done\nfi\nexit ${scannerExit === 3 ? 0 : scannerExit}\n`
    );
    chmodSync(executable, 0o755);
  }
  // The wrapper needs coreutils, but not a system-installed gitleaks. For the
  // unavailable case, check command availability before it invokes coreutils.
  return spawnSync('/bin/bash', ['scripts/scan-model-input.sh', input], {
    encoding: 'utf8',
    env: { ...process.env, PATH: scannerExit === undefined ? dir : `${dir}:/usr/bin:/bin` },
  });
}

describe('model input scan', () => {
  it('clears a successful scan without findings', () => {
    expect(scan(0).status).toBe(0);
  });

  it('blocks findings without printing their values', () => {
    const result = scan(1);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('BLOCK');
  });

  it('blocks when gitleaks is unavailable', () => {
    const result = scan();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('gitleaks unavailable');
  });

  it('blocks a successful process with no scan report', () => {
    expect(scan(3).status).toBe(2);
  });

  it('blocks scanner errors', () => {
    expect(scan(2).status).toBe(2);
  });
});
