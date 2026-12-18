#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
/**
 * Reproducible applier for the Gate M pre-push timeout policy (#250).
 *
 * `~/.config/xp-gate/hooks/pre-push` is outside this repository and an xp-gate
 * update overwrites it. The stock TypeScript Gate M invocation runs gate-m with
 * `gate-m`'s 120s default, which the measured 8-file/1782-mutant workload
 * cannot finish (hosted CI run 50079087037 took 25m6s with a real budget).
 *
 * verify-xp-gate-patches.cjs detects this, and `--fix` restores it; this script
 * exists because the verifier may be run with a different HOME (tests) and the
 * developer needs a standalone command that does not depend on paths inside the
 * verifier.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

export const ORIGINAL_CALL =
  'RUN_TSX_TIMEOUT=600s run_tsx "$MUTATION_SCRIPT" --changed-files "$CHANGED_SOURCE_FILES" > "$MUTATION_OUTPUT" 2>&1';
export const PATCHED_CALL =
  'RUN_TSX_TIMEOUT=3720s run_tsx "$MUTATION_SCRIPT" --changed-files "$CHANGED_SOURCE_FILES" --timeout 3600000 > "$MUTATION_OUTPUT" 2>&1';

function hookPath(home) {
  return join(home, '.config', 'xp-gate', 'hooks', 'pre-push');
}

const home = process.env['HOME'] || homedir();
const file = hookPath(home);
try {
  const source = readFileSync(file, 'utf8');
  if (source.includes(PATCHED_CALL)) {
    process.stdout.write('patch-gate-m-timeout: already applied\n');
  } else {
    const next = source.replace(ORIGINAL_CALL, PATCHED_CALL);
    if (next === source) {
      process.stderr.write(
        'patch-gate-m-timeout: anchor text not found; run verify-xp-gate-patches.cjs\n'
      );
      process.exitCode = 1;
    } else {
      writeFileSync(file, next);
      process.stdout.write('patch-gate-m-timeout: applied\n');
    }
  }
} catch (error) {
  process.stderr.write(`patch-gate-m-timeout: ${error.message}\n`);
  process.exitCode = 1;
}
