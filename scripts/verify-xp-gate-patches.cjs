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

// #250 timeout budget, single-sourced: the runner gets 60 minutes
// (gate-m --timeout, milliseconds), the outer shell wrapper gets the same
// 3600s plus a 120s margin so the runner can be terminated by its own timer
// and still write a report instead of being SIGKILLed by the wrapper.
const RUNNER_TIMEOUT_MS = 3_600_000;
const SHELL_MARGIN_SECONDS = 120;
const RUNNER_TIMEOUT_SECONDS = RUNNER_TIMEOUT_MS / 1000;
const SHELL_TIMEOUT_SECONDS = RUNNER_TIMEOUT_SECONDS + SHELL_MARGIN_SECONDS;

const ORIGINAL_HOOK_CALL =
  'RUN_TSX_TIMEOUT=600s run_tsx "$MUTATION_SCRIPT" --changed-files "$CHANGED_SOURCE_FILES" > "$MUTATION_OUTPUT" 2>&1';
const PATCHED_HOOK_CALL = `RUN_TSX_TIMEOUT=${SHELL_TIMEOUT_SECONDS}s run_tsx "$MUTATION_SCRIPT" --changed-files "$CHANGED_SOURCE_FILES" --timeout ${RUNNER_TIMEOUT_MS} > "$MUTATION_OUTPUT" 2>&1`;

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
    name: 'stryker-runner: --mutate joined with a comma',
    file: RUNNER,
    // Upstream fixed the repeated-flag bug. The positive marker is the fixed
    // call shape; the old shape appears only in a JSDoc example, so it is
    // matched as executable code (not in comments) to keep a regression
    // guard without tripping on the documentation.
    marker: "files.join(',')",
    absent: 'options.files.flatMap',
    symptom: 'only the last changed file is mutated; the others score 0 and BLOCK the push',
    fixable: false,
  },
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
  if (source.includes(PATCHED_HOOK_CALL))
    return { ok: true, changed: false, source, reason: 'already-patched' };
  const replaced = source.replace(ORIGINAL_HOOK_CALL, PATCHED_HOOK_CALL);
  if (replaced !== source) return { ok: true, changed: true, source: replaced, reason: 'exact' };
  // Any gate-m line that carries the right arguments but not our explicit
  // --timeout is a partial/older patch. Rewrite it regardless of quoting or
  // timeout wrapper so the verifier never reports OK on a half-patched hook.
  const partial =
    /RUN_TSX_TIMEOUT=\d+s run_tsx\s+"?\$MUTATION_SCRIPT"? --changed-files "\$CHANGED_SOURCE_FILES"(?! --timeout \d+) > "\$MUTATION_OUTPUT" 2>&1/;
  if (partial.test(source)) {
    return {
      ok: true,
      changed: true,
      source: source.replace(partial, PATCHED_HOOK_CALL),
      reason: 'partial',
    };
  }
  return { ok: false, changed: false, source, reason: 'anchor-missing' };
}

/**
 * Source text with comment-only lines removed, so a regression marker that also
 * appears in a JSDoc example is not mistaken for live code (measured: the
 * upstream runner keeps the old `options.files.flatMap` shape in its comment
 * explaining the fix).
 */
function sourceCode(source) {
  return source
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      return !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*');
    })
    .join('\n');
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
  if (check.absent !== undefined && sourceCode(source).includes(check.absent)) {
    say(`MISSING  ${check.name}`);
    say(`         ${check.file}`);
    say(`         symptom: ${check.symptom}`);
    say('         needs a manual edit; see AGENTS.md (Gate M patches).');
    failures += 1;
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
      say('         run with --fix to restore it, or update the call in the hook to:');
      say(`         ${PATCHED_HOOK_CALL}`);
      failures += 1;
    }
  } else {
    say('         run with --fix to restore it, or update the call in the hook to:');
    say(`         ${PATCHED_HOOK_CALL}`);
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
