#!/usr/bin/env node
/**
 * Verify (and optionally restore) the local xp-gate mutations that make Gate M
 * able to produce a verdict at all.
 *
 * xp-gate installs its hooks and modules under `~/.config/xp-gate/`, which is
 * outside this repository. Two upstream bugs there made Gate M report 0.0% or
 * SKIP regardless of test quality:
 *
 *   1. `runners/stryker-runner.ts` passed `--config` (not a Stryker option) and
 *      repeated `--mutate` (only the last occurrence wins). Current xp-gate
 *      passes the config as the final positional argument and joins the file
 *      list — both markers below confirm the fix is present.
 *   2. The same file read `mutationScore` / `nrOfMutants` from the report, but
 *      Stryker 9 writes schema 1.0: a raw mutant list with no aggregate fields.
 *      Current xp-gate aggregates from the mutant list (`aggregateFromMutants`).
 *   3. `hooks/pre-push` runs the TypeScript mutation gate without `--timeout`,
 *      so gate-m uses its 120s default. The measured 8-file/1782-mutant load
 *      needs ~25 min (hosted CI run 50079087037), so every local push degrades
 *      to SKIP (timed out). It is restored here with `--fix` (#250).
 *
 * Exit codes: 0 = all patches present, 1 = at least one missing.
 */
const { readFileSync, writeFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');

const FIX = process.argv.includes('--fix');

/** CLI output goes through here: this repo bans `console` (Biome `noConsole`). */
function say(line) {
  process.stdout.write(`${line}\n`);
}

const XPGATE = join(homedir(), '.config', 'xp-gate');
const RUNNER = join(XPGATE, 'modules', 'mutation', 'runners', 'stryker-runner.ts');
const HOOK = join(XPGATE, 'hooks', 'pre-push');

const ORIGINAL_HOOK_CALL =
  'RUN_TSX_TIMEOUT=600s run_tsx "$MUTATION_SCRIPT" --changed-files "$CHANGED_SOURCE_FILES" > "$MUTATION_OUTPUT" 2>&1';
const PATCHED_HOOK_CALL =
  'RUN_TSX_TIMEOUT=3720s run_tsx "$MUTATION_SCRIPT" --changed-files "$CHANGED_SOURCE_FILES" --timeout 3600000 > "$MUTATION_OUTPUT" 2>&1';

function readOrNull(path) {
  try {
    return readFileSync(path, 'utf-8');
  } catch {
    return null;
  }
}

const hookSource = readOrNull(HOOK);
const runnerSource = readOrNull(RUNNER);

const checks = [
  {
    name: 'stryker-runner: config passed as a positional argument',
    file: RUNNER,
    marker: '...(configPath ? [configPath] : [])',
    symptom: "stryker exits with `error: unknown option '--config'`",
    fixable: false,
  },
  {
    name: 'stryker-runner: scores aggregated from the mutant list',
    file: RUNNER,
    marker: 'aggregateFromMutants',
    symptom: 'every file reads undefined and is reported as a 0.0% mutation score',
    fixable: false,
  },
  {
    name: 'pre-push: explicit --timeout for the TypeScript mutation gate',
    file: HOOK,
    marker: '--changed-files "$CHANGED_SOURCE_FILES" --timeout 3600000',
    symptom: 'gate uses the 120s default and every push degrades to SKIP (timed out)',
    fixable: true,
  },
];

/**
 * Rewrite the stock hook call to the measured budget.
 *
 * The runner check that used to sit here looked for the old bug markers and
 * reported a MISSING that no longer existed once xp-gate fixed the runner. The
 * hook line itself is the one this repo still has to maintain (#250). The
 * timeout wrapper may appear as `RUN_TSX_TIMEOUT=600s run_tsx ...` or as a bare
 * `run_tsx ...`; both forms are replaced with the explicit budget.
 */
function restoreHookTimeout(source) {
  if (source.includes(PATCHED_HOOK_CALL)) return { ok: true, changed: false, source };
  const replaced = source.replace(ORIGINAL_HOOK_CALL, PATCHED_HOOK_CALL);
  if (replaced !== source) return { ok: true, changed: true, source: replaced };
  // Older hook wording without the explicit file list (pre-#404 templates).
  const loose =
    /RUN_TSX_TIMEOUT=600s run_tsx\s+"?\$MUTATION_SCRIPT"? --changed-files "\$CHANGED_SOURCE_FILES"> "\$MUTATION_OUTPUT" 2>&1/;
  if (loose.test(source)) {
    return {
      ok: true,
      changed: true,
      source: source.replace(loose, PATCHED_HOOK_CALL),
    };
  }
  return { ok: false, changed: false, source };
}

let failures = 0;
let restoredCount = 0;

for (const check of checks) {
  const source = check.file === HOOK ? hookSource : runnerSource;
  if (source === null) {
    say(`SKIP     ${check.name}`);
    say(`         ${check.file} not found — is xp-gate installed?`);
    continue;
  }
  if (source.includes(check.marker)) {
    say(`OK       ${check.name}`);
    continue;
  }

  say(`MISSING  ${check.name}`);
  say(`         ${check.file}`);
  say(`         symptom: ${check.symptom}`);

  if (!check.fixable) {
    say('         needs a manual edit; see AGENTS.md (Gate M patches).');
    failures += 1;
    continue;
  }

  if (FIX) {
    const restored = restoreHookTimeout(source);
    if (restored.ok) {
      if (restored.changed) writeFileSync(check.file, restored.source, 'utf-8');
      say('         restored.');
      restoredCount += 1;
    } else {
      say('         run with --fix to restore it.');
      failures += 1;
    }
  } else {
    say('         run with --fix to restore it.');
    failures += 1;
  }
}

say('');
if (failures > 0) {
  say(`Gate M cannot be trusted: ${failures} patch(es) missing.`);
  process.exit(1);
}
if (restoredCount > 0) {
  say(`Restored ${restoredCount} patch(es). Gate M should work now.`);
} else {
  say('All Gate M patches are in place.');
}
