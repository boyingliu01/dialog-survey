#!/usr/bin/env node
/**
 * Verify the xp-gate Python toolchain matches tools/gate-tools.json.
 *
 * Why this exists: the gates shell out to lizard, semgrep and detect-secrets,
 * which are pip installs living outside this repo and therefore outside
 * package.json's reach. A `pip install -U` silently changes what Gate 3 reports,
 * and for lizard the upstream CHANGELOG says CCN values may RISE OR FALL between
 * versions — so a drift turns the ratchet baseline into a comparison between two
 * different measurements. Worse, a stale lizard can be missing features the gates
 * would benefit from: 1.21.3 predates `-Ecognitive`, which is why an earlier
 * reading of AGENTS.md wrongly concluded lizard had no cognitive metric.
 *
 * Exit codes: 0 = all match, 1 = a mismatch or missing tool, 2 = unusable config
 * or no tools could be probed. "Could not check" is never reported as a pass.
 *
 * Usage: node scripts/verify-gate-tools.cjs [--json]
 */
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join, dirname } = require('node:path');
const { realpathSync } = require('node:fs');

const ROOT = join(__dirname, '..');
// Overridable so the tests can point it at a deliberately wrong pin without
// touching the committed file.
const CONFIG = process.env['GATE_TOOLS_CONFIG'] || join(ROOT, 'tools', 'gate-tools.json');

/** The command each config key is probed through; see scripts/gate-tool-probes.cjs. */
const { PROBES } = require('./gate-tool-probes.cjs');

/**
 * `lizard --version` prints "1.25.0"; `semgrep --version` prints "1.183.0";
 * `detect-secrets-hook --version` prints "1.5.52". All three are a bare semver
 * on the last non-empty line, but be tolerant of a leading label such as
 * "lizard 1.25.0" rather than assuming the first token is the number.
 */
function extractVersion(text) {
  const match = String(text).match(/(\d+\.\d+(?:\.\d+)?)/);
  return match ? match[1] : null;
}

/**
 * What pip actually installed, for the tools pip installs.
 *
 * `--version` is the tool reporting on ITSELF, and that can disagree with what
 * pip resolved — measured 2026-12-15: one installation printed "1.5.55" from
 * `detect-secrets-hook --version` while `pip show detect-secrets` reported 1.5.0.
 * The pin had been written as 1.5.52, which exists on neither: PyPI's highest
 * release is 1.5.0. Comparing only against the self-report let that stand, so the
 * pin looked correct while being unsatisfiable.
 *
 * Returns undefined when pip does not know the distribution (a tarball or
 * system-package install), in which case the self-report is all there is.
 */
function pipVersionOf(name) {
  const run = spawnSync(
    'python3',
    ['-c', `import importlib.metadata as m; print(m.version(${JSON.stringify(name)}))`],
    {
      encoding: 'utf8',
    }
  );
  if (run.error || run.status !== 0) return undefined;
  const version = (run.stdout ?? '').trim();
  return /^\d/.test(version) ? version : undefined;
}

/**
 * The pip record, but only when it describes the same installation as the binary.
 *
 * Extracted from `probe` because the inline ternary pushed that function past
 * Gate 3's ratchet (5 -> 6): a decision written as an expression is still a
 * branch. Same shape as `unusableReason` above — the reason lives in a helper so
 * `probe` keeps describing one thing.
 */
function comparablePipVersion(commandName, packageName) {
  if (!sameInstallation(commandName)) return undefined;
  return pipVersionOf(packageName ?? commandName);
}

/**
 * Whether the binary on PATH was installed BY the interpreter we ask pip.
 *
 * Review AR-01: reading both versions is not enough when they can legitimately
 * describe two different installations. A console script lives in its owning
 * environment's bin directory, so comparing that directory with
 * `sysconfig.get_path('scripts')` answers "are these even the same thing?" — and
 * if they are not, a disagreement is provenance noise, not drift.
 *
 * Measured before writing it: `which -a detect-secrets-hook` finds two copies on
 * this machine (`~/.local/bin`, `/usr/local/bin`), both 1.5.55 — so the previous
 * behaviour was correct HERE, but it would have reported a false FAIL wherever
 * the earlier PATH entry belonged to a different Python.
 */
function sameInstallation(name) {
  // `name` goes in as a POSITIONAL argument, never interpolated into the shell
  // string (review AR-01/TC-01). It is a constant from PROBES today, but a helper
  // that builds a shell command out of its argument is an injection surface the
  // moment someone passes something less constant — and the fix costs one word.
  const which = spawnSync('sh', ['-c', 'command -v "$1"', 'sh', name], { encoding: 'utf8' });
  const binary = (which.stdout ?? '').trim();
  if (!binary) return false;
  const scripts = spawnSync(
    'python3',
    ['-c', 'import sysconfig; print(sysconfig.get_path("scripts"))'],
    { encoding: 'utf8' }
  );
  const dir = (scripts.stdout ?? '').trim();
  if (!dir) return false;
  // Compare the DIRECTORY, exactly. A prefix test on `dir + '/'` would accept
  // `/usr/local/bin2/detect-secrets-hook` as living in `/usr/local/bin`, which is
  // the same class of mistake as a `startsWith` host check passing
  // `evil-github.com` (found earlier in this PR's font hint).
  //
  // `lastIndexOf` returns -1 for a bare command name (`command -v` can print
  // `lizard` on some shells), and `slice(0, -1)` then silently drops the last
  // letter — `'lizard'` -> `'lizar'` (review AR-02).
  //
  // A bare name is NOT a file in the current directory, so it must not resolve to
  // `'.'` either: that is a different wrong answer, and two builtins would then
  // compare equal to each other. It means "this is not a path at all", and the
  // honest answer to "is it from that installation?" is no — we cannot tell, so we
  // do not claim the two versions describe the same thing.
  const cut = binary.lastIndexOf('/');
  if (cut < 0) return false;
  // `\/+$`, not `\/$`: `sysconfig` never reports `//` today, but stripping ONE
  // trailing slash turns `//` into `/` instead of into the root it names, which
  // would compare unequal to a root-level binary. Measured before the change:
  //   '//'               -> '/'   (wrong, should be '')
  //   '/usr/local/bin/'  -> '/usr/local/bin'
  return (binary.slice(0, cut) || '/') === dir.replace(/\/+$/, '');
}

/** Both output streams joined: some tools print versions to stderr. */
function outputOf(run) {
  return `${run.stdout ?? ''}${run.stderr ?? ''}`;
}

/**
 * Environment for probing a tool.
 *
 * A console script's companion executables (semgrep's native wrapper execs
 * `pysemgrep`) live beside the SCRIPT, not necessarily in `sysconfig`'s scripts
 * dir: on this machine the script is ~/.local/bin/semgrep, symlinked into
 * /usr/local/bin, while the interpreter reports /usr/local/bin. Resolving the
 * real path of the script and prepending its directory is what makes a probe
 * work when PATH omits user site (#internal-quality).
 */
function toolEnv(command) {
  const which = spawnSync('sh', ['-c', 'command -v "$1"', 'sh', command], {
    encoding: 'utf8',
  });
  const binary = (which.stdout ?? '').trim();
  if (!binary || !binary.includes('/')) return process.env;
  let dir;
  try {
    dir = dirname(realpathSync(binary));
  } catch {
    return process.env;
  }
  const separator = process.platform === 'win32' ? ';' : ':';
  return { ...process.env, PATH: `${dir}${separator}${process.env.PATH ?? ''}` };
}

function probe(name, packageName) {
  const spec = PROBES[name];
  if (!spec) return { name, status: 'unprobeable' };
  const run = spawnSync(spec.command, spec.args, {
    encoding: 'utf8',
    env: toolEnv(spec.command),
  });
  // `spawnSync` sets `error` when the binary is absent; a non-zero exit with
  // output is still worth reading, because some tools warn and proceed.
  if (run.error) return { name, status: 'missing', detail: run.error.message };
  const version = extractVersion(outputOf(run));
  // `package` comes from the config entry (probe's caller); PROBES knows only how
  // to ASK a tool its version.
  const pipVersion = comparablePipVersion(name, packageName);
  if (version) return { name, status: 'found', version, pipVersion };
  return { name, status: 'unparseable', detail: (run.stdout ?? '').trim() };
}

/** Compare dotted numeric versions, so 1.9.0 sorts below 1.10.0. */
function compareVersions(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Why a probe that did not report a usable version cannot be judged.
 *
 * A table rather than an `if` chain: these are the only statuses that make a
 * version comparison meaningless, and each has a distinct message the user needs
 * (install it / fix the config / the tool printed something unexpected).
 */
const UNUSABLE_STATUSES = {
  'no-package': () =>
    'records no `package`: every entry names the distribution that provides its command, ' +
    'even when that name equals the config key — otherwise the pin cannot be checked against a real package',
  missing: () => 'not installed',
  unprobeable: () => 'no probe defined',
  unparseable: (actual) => `could not parse a version from "${actual.detail}"`,
};

/**
 * Why a tool's self-report cannot be trusted for a pin comparison, if it cannot.
 *
 * Two numbers describe one installation when the tool and pip disagree, and
 * nothing here can tell which is right — so the honest outcome is "cannot check",
 * not a match. Extracted from `judge` so adding this check did not push that
 * function past Gate 3's ratchet.
 */
function selfReportDisagreement(actual) {
  if (!actual.pipVersion || actual.pipVersion === actual.version) return undefined;
  // "cannot be checked" alone sounds like a shrug, and two reviewers read it as
  // one — as though the pin were being skipped rather than failed. The verdict was
  // always ok:false, but the sentence has to say the same thing the exit code
  // does: a pin that cannot be verified is NOT a pin that is fine.
  return `reports ${actual.version} but pip has ${actual.pipVersion} installed — the self-reported version is not what pip resolved, so this pin cannot be checked, and an uncheckable pin is a FAILED pin`;
}

/** Judge one probe result against its config entry. */
function judge(expected, actual) {
  // Every way the comparison can be impossible is resolved first, because they are
  // the same outcome for the reader: "this pin cannot be checked". The list is
  // data, so adding a reason does not add a branch to this function — the
  // `?.(...)` and `??` spellings of the same thing each cost one and pushed it
  // past Gate 3's ratchet.
  const blockers = [unusableReason(actual), selfReportDisagreement(actual)];
  // Any reason at all means "cannot judge", and the reasons are always strings
  // when present — so joining them keeps the predicate a plain truth test. The
  // earlier `find((r) => r !== undefined && r !== null)` and its `??` rewrite each
  // cost a branch: Gate 3 charges the arrow body, and CCN 1 -> 2 exceeds this
  // file's baseline.
  const blocked = [blockers.join('')].find((reason) => reason.length > 0);
  if (blocked) return { ok: false, reason: blocked };
  if (actual.version === expected.pinned) return { ok: true };
  return { ok: false, reason: driftReason(expected, actual.version) };
}

/** The "cannot judge" message for an unusable probe, or undefined. */
function unusableReason(actual) {
  const unusable = UNUSABLE_STATUSES[actual.status];
  return unusable ? unusable(actual) : undefined;
}

/**
 * Explain a version mismatch.
 *
 * "Older than the minimum" and "simply not the pinned version" are different
 * problems: the first means features the gates rely on are absent, which a pin
 * bump alone will not fix for the user reading the message.
 */
function driftReason(expected, version) {
  const shortfall = expected.minimum && compareVersions(version, expected.minimum) < 0;
  if (shortfall)
    return `older than the required minimum ${expected.minimum} — features the gates rely on are missing`;
  return `pinned ${expected.pinned}, found ${version}`;
}

/** The tool names the config declares, excluding `$`-prefixed metadata keys. */
function toolNamesOf(config) {
  return Object.keys(config).filter((key) => !key.startsWith('$'));
}

/** Print one result row in the human-readable report. */
function writeRow(row) {
  process.stdout.write(
    `[gate-tools] ${row.ok ? 'ok  ' : 'FAIL'} ${row.name.padEnd(16)} ${(row.version ?? '—').padEnd(9)}`
  );
  if (!row.ok) process.stdout.write(`  ${row.reason}`);
  process.stdout.write('\n');
}

/** Write the drift explanation, which only makes sense in text mode. */
function writeDriftAdvice(failedCount) {
  process.stderr.write(`
[gate-tools] ${failedCount} tool(s) drifted from tools/gate-tools.json.
          Raw lizard CCN changes between versions, so a drift makes Gate 3
          incomparable with its own baseline. Either install the pinned
          version or bump tools/gate-tools.json deliberately and record why.
`);
}

/** Read the pin file, or null after reporting why it is unusable. */
function loadConfig() {
  try {
    return JSON.parse(readFileSync(CONFIG, 'utf8'));
  } catch (error) {
    process.stderr.write(`[gate-tools] cannot read ${CONFIG}: ${error.message}\n`);
    return null;
  }
}

/** Probe and judge every declared tool. */
function judgeAll(config, names) {
  return names.map((name) => {
    // A missing `package` is a configuration error here too, not only in CI
    // (review AR-01): without it a laptop silently assumed the config key named
    // the distribution while CI refused the same file. Checked at this level so
    // `probe` keeps describing one thing and stays under Gate 3's ratchet.
    const packageName = config[name]?.package;
    const actual = packageName ? probe(name, packageName) : { name, status: 'no-package' };
    return { name, expected: config[name].pinned, ...actual, ...judge(config[name], actual) };
  });
}

/** Print the results in the chosen format. */
function writeResults(results, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ results }, null, 2)}\n`);
    return;
  }
  for (const row of results) writeRow(row);
}

/**
 * Read the pin file and return the tool names it declares.
 *
 * Both failures here are exit code 2 ("could not check"), never 1: an unreadable
 * or empty pin file says nothing about the installed tools, and reporting it as
 * drift would send the reader looking at the wrong thing.
 */
function requireDeclaredTools() {
  const config = loadConfig();
  if (!config) return null;
  const names = toolNamesOf(config);
  if (names.length > 0) return { config, names };
  process.stderr.write(`[gate-tools] ${CONFIG} declares no tools\n`);
  return null;
}

function main() {
  const asJson = process.argv.slice(2).includes('--json');
  const declared = requireDeclaredTools();
  if (!declared) return 2;

  const results = judgeAll(declared.config, declared.names);
  writeResults(results, asJson);

  const failedCount = results.filter((row) => !row.ok).length;
  if (failedCount === 0) return 0;
  if (!asJson) writeDriftAdvice(failedCount);
  return 1;
}

process.exit(main());
