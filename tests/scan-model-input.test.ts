import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
      `#!/usr/bin/env bash\nif [[ ${scannerExit} != 3 ]]; then\n  while [[ $# -gt 0 ]]; do\n    if [[ "$1" == --report-path ]]; then\n      if [[ $MOCK_FINDINGS == 1 ]]; then printf '[{\"RuleID\":\"test\"}]' > "$2"; else printf '[]' > "$2"; fi\n      shift\n    fi\n    shift\n  done\nfi\nexit ${scannerExit === 3 ? 0 : scannerExit}\n`
    );
    chmodSync(executable, 0o755);
  }
  // The wrapper needs coreutils, but not a system-installed gitleaks. For the
  // unavailable case, check command availability before it invokes coreutils.
  return spawnSync('bash', ['scripts/scan-model-input.sh', input], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}:${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: dir,
      MOCK_FINDINGS: scannerExit === 1 ? '1' : '0',
    },
  });
}

describe('model input scan', () => {
  it('clears a successful scan without findings', () => {
    expect(scan(0).status).toBe(0);
  });

  it('scans the exact input source rather than a temporary copy', () => {
    const dir = mkdtempSync(join(tmpdir(), 'model-input-args-'));
    dirs.push(dir);
    const input = join(dir, 'input.txt');
    writeFileSync(input, 'review material');
    const executable = join(dir, 'gitleaks');
    writeFileSync(
      executable,
      '#!/usr/bin/env bash\nprintf "%s\\n" "$@" > "$HOME/gitleaks-args.tmp"\nexit 2\n'
    );
    chmodSync(executable, 0o755);
    const result = spawnSync('bash', ['scripts/scan-model-input.sh', input], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir },
    });
    expect(result.status).toBe(2);
    const args = readFileSync(join(dir, 'gitleaks-args.tmp'), 'utf8').trim().split('\n');
    expect(args).toContain('detect');
    expect(args).toContain('--no-git');
    expect(args[args.indexOf('--source') + 1]).toBe(input);
  });

  it('blocks findings without printing their values', () => {
    const result = scan(1);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('BLOCK');
  });

  it('blocks when gitleaks is unavailable', () => {
    const result = scan();
    expect(result.error ?? result.status).toBeTruthy();
  });

  it('blocks a successful process with no scan report', () => {
    expect(scan(3).status).toBe(2);
  });

  it('blocks scanner errors', () => {
    expect(scan(2).status).toBe(2);
  });

  it('blocks a malformed scanner report', () => {
    const dir = mkdtempSync(join(tmpdir(), 'model-input-malformed-'));
    dirs.push(dir);
    const input = join(dir, 'input.txt');
    writeFileSync(input, 'review material');
    const executable = join(dir, 'gitleaks');
    writeFileSync(
      executable,
      '#!/usr/bin/env bash\nwhile [[ $# -gt 0 ]]; do\n  if [[ "$1" == --report-path ]]; then printf "not-json" > "$2"; shift; fi\n  shift\ndone\nexit 0\n'
    );
    chmodSync(executable, 0o755);
    const result = spawnSync('bash', ['scripts/scan-model-input.sh', input], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir },
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('scanner report is invalid');
  });

  it('blocks a report that disagrees with the scanner status', () => {
    const dir = mkdtempSync(join(tmpdir(), 'model-input-mismatch-'));
    dirs.push(dir);
    const input = join(dir, 'input.txt');
    writeFileSync(input, 'review material');
    const executable = join(dir, 'gitleaks');
    writeFileSync(
      executable,
      '#!/usr/bin/env bash\nwhile [[ $# -gt 0 ]]; do\n  if [[ "$1" == --report-path ]]; then printf \'[{"RuleID":"test"}]\' > "$2"; shift; fi\n  shift\ndone\nexit 0\n'
    );
    chmodSync(executable, 0o755);
    const result = spawnSync('bash', ['scripts/scan-model-input.sh', input], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir },
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('does not match status');
  });
});
