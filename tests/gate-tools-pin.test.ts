import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * Guards for tools/gate-tools.json and the script that enforces it.
 *
 * The point of the pin is that a `pip install -U` cannot silently change what
 * Gate 3 measures. These tests assert the *mechanism*, not the concrete version
 * numbers: asserting "lizard is 1.25.0" would make the suite fail on any machine
 * with a different (but equally valid) pin, and would say nothing about whether
 * drift is actually detected.
 */

const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'verify-gate-tools.cjs');
const CONFIG = join(import.meta.dirname, '..', 'tools', 'gate-tools.json');

interface GateToolsConfig {
  [key: string]: unknown;
}

function readConfig(): GateToolsConfig {
  return JSON.parse(readFileSync(CONFIG, 'utf8')) as GateToolsConfig;
}

/** Run the verifier against a config file of our choosing. */
function runVerifier(
  configPath?: string,
  envOverride?: NodeJS.ProcessEnv
): { code: number; stdout: string; stderr: string } {
  const env = { ...process.env, ...(envOverride ?? {}) };
  if (configPath) env['GATE_TOOLS_CONFIG'] = configPath;
  const result = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env });
  return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

/**
 * Whether every pinned tool is actually installed on this machine.
 *
 * The verifier exits 1 when a tool is missing, and that is correct behaviour.
 * The consequence for THESE tests is that they can only assert anything where
 * the tools exist. They used to assert unconditionally, so the npm publish job
 * on a bare `ubuntu-latest` runner printed `FAIL lizard —` (no version at all)
 * and failed the release — twice, v1.14.1 and v1.19.0.
 *
 * The gate toolchain is a local-development prerequisite (`xp-gate bootstrap`),
 * not a CI dependency; `tools/gate-tools.json` exists so a developer's
 * `pip install -U` cannot silently move what Gate 3 measures. Skipping when the
 * tools are absent does not weaken the guarantee: the drift mechanism is still
 * asserted on every machine that has them, and "a missing tool fails" is
 * covered separately by the stub-PATH test below.
 */
/**
 * Whether the pinned toolchain is present.
 *
 * In CI an absent toolchain is a FAILURE, not a skip (TC-02): if the runner never
 * installs lizard / semgrep / detect-secrets, these two cases skip forever and the
 * pin is enforced nowhere — a green badge over an unrun check, which is the exact
 * failure this file exists to catch. Locally the absence is ordinary (most
 * checkouts do not have the gate toolchain installed) and skipping is right.
 *
 * GitHub Actions sets `CI=true`; see tests/helpers/browser-available.ts for the
 * same reasoning applied to browsers.
 */
function toolchainInstalled(): boolean {
  const installed = runVerifier().code === 0;
  // Not just CI: GitHub Actions always sets it, but a self-hosted or alternative
  // runner may set only its own vendor variable — and then the absence would read
  // as a laptop and skip, which is the hole this guard exists to close.
  //
  // `??` and `Boolean()` were both wrong here, in opposite directions:
  //   `CI=""`    — `??` stops at the empty string, so a runner that sets CI to ""
  //                and GITHUB_ACTIONS to "true" is read as a laptop (fail-OPEN,
  //                the dangerous direction).
  //   `CI=false` — `Boolean("false")` is true, so a developer who opts out with
  //                the widespread `CI=false` convention gets fail-CLOSED errors
  //                on their own laptop.
  // So each variable is normalised: present, non-empty, and not an explicit
  // negation.
  //
  // `CI=''` is treated as SET, not as absent (review AR-03): a runner that exports
  // an empty value is a runner, and reading its emptiness as "not CI" is a silent
  // skip inside the fail-closed guard that exists to prevent silent skips. Only an
  // explicit opt-out ('0' / 'false') counts as a no; an empty string does not.
  const on = (v: string | undefined): boolean =>
    v !== undefined && v !== '0' && v.toLowerCase() !== 'false';
  const inCi =
    on(process.env['CI']) ||
    on(process.env['GITHUB_ACTIONS']) ||
    on(process.env['GITLAB_CI']) ||
    on(process.env['BUILDKITE']) ||
    on(process.env['JENKINS_URL']);
  if (!installed && inCi) {
    throw new Error(
      [
        'The pinned gate toolchain is not installed, and this is CI.',
        'The two verification cases below would skip, leaving the pin enforced nowhere.',
        'Install it (see tools/gate-tools.json + scripts/verify-gate-tools.cjs), or',
        'remove this suite from the job explicitly — do not let it report green.',
      ].join('\n')
    );
  }
  return installed;
}

describe('tools/gate-tools.json', () => {
  /**
   * Two distributions must never claim the same module.
   *
   * `bc-detect-secrets` (the fork) and upstream `detect-secrets` both install a
   * module named `detect_secrets`, so whichever pip installs last silently wins
   * and the pin starts describing a package that is not the one running. The pin
   * file records `bc-detect-secrets` precisely because checkov requires the fork;
   * this asserts the environment has not been given the other one as well.
   *
   * Advisory rather than fatal when the environment has neither (a bare checkout):
   * the assertion is about not having BOTH.
   */
  it('does not let two distributions own the same module', () => {
    // Upstream `detect-secrets` and the fork `bc-detect-secrets` BOTH install a
    // module named `detect_secrets`, so pip's last install silently wins and the
    // pin starts describing a package that is not the one running. The pin file
    // names the fork because checkov requires it; this asserts the environment has
    // not also been given the upstream distribution.
    //
    // Scoped to the collision the project actually has. A general "these two
    // packages share a module" detector needs the wheel metadata for both, which
    // is a different tool; what matters here is that this specific pair stays
    // exclusive, and that is checkable with one import.
    // Ask the interpreter that RUNS the hook, not whatever `python3` means on
    // PATH. Measured here: the hook's shebang is python3.14, which has only the
    // fork; python3.10 on PATH has BOTH (detect-secrets 1.5.0 and
    // bc-detect-secrets 1.5.52) and is not used by any gate. Asserting against
    // the wrong interpreter would fail on a machine whose gates are fine.
    const hook = spawnSync('sh', ['-c', 'command -v detect-secrets-hook'], {
      encoding: 'utf8',
    }).stdout.trim();
    // Both console-script shebang shapes, resolved explicitly:
    //   #!/path/to/python        -> that path
    //   #!/usr/bin/env python3   -> python3, looked up on PATH
    // Reading the shebang as a raw path is right for the first and wrong for the
    // second, where the raw string names a program literally called
    // "/usr/bin/env python3". Every failure (no hook, empty shebang, a bare word
    // that is not a path) falls back to `python3` rather than throwing: this check
    // validates a pin and must not become a test of how the hook was built.
    const interpreter = ((): string => {
      const raw = (
        hook
          ? spawnSync('head', ['-1', hook], { encoding: 'utf8' })
              .stdout.replace(/^#!\s*/, '')
              .trim()
          : ''
      ).trim();
      // `.trim()` twice on purpose: `#!/bin/sh ` (trailing space) and a
      // whitespace-only shebang both have to reach the `!raw` branch, or the
      // guard passes a string that split into empty tokens.
      if (!raw) return 'python3';
      const [first, ...rest] = raw.split(/\s+/).filter(Boolean);
      if (!first) return 'python3';
      // `env` exactly, or a path ending in `/env`: `endsWith('env')` alone
      // misreads `/usr/bin/virtualenv` and `~/.pyenv/.../env` as the command.
      const isEnv = first === 'env' || first.endsWith('/env');
      if (!isEnv) return rest.length > 0 ? first : raw;
      // Inside `env`: skip flags (`-S`, `-u`) AND `NAME=value` assignments, which
      // `env` accepts before the command. `env -S "python3 -u"` keeps the quoting
      // inside one token, so the value never looks like an assignment or a flag.
      const program = rest.find(
        (word) => !word.startsWith('-') && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)
      );
      // A bare `env` with no program names no interpreter; fall back rather than
      // hand the caller the string "env".
      return program ?? 'python3';
    })();
    const installed = (pkg: string): boolean =>
      spawnSync(
        interpreter,
        ['-c', `import importlib.metadata as m; m.version(${JSON.stringify(pkg)})`],
        {
          encoding: 'utf8',
        }
      ).status === 0;

    const present = ['detect-secrets', 'bc-detect-secrets'].filter(installed);
    expect(
      present.length,
      `${present.join(' and ')} both install a module called detect_secrets; only one can be present, so a pin naming one cannot be verified against an environment running the other`
    ).toBeLessThan(2);
  });

  /**
   * `package` is not optional for a tool whose command name is not its
   * distribution name.
   *
   * Review AR-01/AR-02: every fallback in this repository is `entry.package ??
   * name`, which silently assumes the command name is the distribution name. That
   * assumption is exactly the one that was wrong — `detect-secrets-hook` comes
   * from `bc-detect-secrets` — and it fails as a 404 from PyPI (or a confusing
   * "pip has no metadata" from the verifier) rather than as the real answer.
   *
   * The rule this encodes: PROBES says which COMMAND to run; the pin file says
   * which DISTRIBUTION that command comes from. Where they differ, the pin file
   * must say so explicitly. A tool whose command name equals its distribution
   * name needs no `package`.
   */
  it('names the distribution whenever the command is not the package', () => {
    const config = readConfig() as Record<string, { pinned: string; package?: string }>;
    // The structural fact: when the config KEY (which is the command the gates
    // run) differs from the command this repo actually invokes, the two cannot be
    // assumed to name the same distribution. `detect-secrets` vs
    // `detect-secrets-hook` is exactly that, and it is what let a wrong pin stand.
    //
    // PROBES is imported here for the probe side of the pairing: an entry with no
    // probe is never asked for a version, and a probe with no entry is never
    // checked. The first version of this test read the table out of the source
    // with a regex, matched nothing (`detect-secrets` is written quoted because of
    // the hyphen) and passed while `package` was deleted — a contract test that
    // reads its subject through a pattern is a decoration, so both sides are
    // imported now.
    const { PROBES } = createRequire(import.meta.url)('../scripts/gate-tool-probes.cjs') as {
      PROBES: Record<string, { command: string; args: string[] }>;
    };
    // Every declared pin must have a probe, or it is never verified; every probe
    // must have a pin, or the gate runs a version nobody chose.
    expect(
      Object.keys(config)
        .filter((k) => !k.startsWith('$') && config[k]?.pinned)
        .sort(),
      'tools/gate-tools.json and scripts/gate-tool-probes.cjs disagree about which tools exist'
    ).toEqual(Object.keys(PROBES).sort());
    for (const [key, entry] of Object.entries(config)) {
      if (key.startsWith('$') || !entry?.pinned) continue;
      // EVERY entry names its distribution, not only those whose command differs.
      // The weaker rule ("required when command !== key") still encodes the
      // assumption that a matching key and command imply a matching distribution —
      // which is the assumption this whole change removed. Requiring it always
      // means the CI install and the PyPI check never guess.
      expect(
        Boolean(entry.package),
        `${key} records no \`package\`. Every entry names the distribution that provides its command, even when that name is the same as the config key — otherwise the CI install and the PyPI check fall back to assuming the key is the package and can query a distribution that does not provide this version`
      ).toBe(true);
    }
  });

  it('pins lizard at or above 1.24.1, where -Ecognitive landed', () => {
    const config = readConfig() as { lizard: { pinned: string; minimum: string } };
    expect(config.lizard.minimum).toBe('1.24.1');

    const [major, minor] = config.lizard.pinned.split('.').map(Number);
    const atLeast = major > 1 || (major === 1 && (minor ?? 0) >= 24);
    expect(
      atLeast,
      `pinned lizard ${config.lizard.pinned} predates the cognitive-complexity feature (1.24.1)`
    ).toBe(true);
  });

  it('gives every pinned tool a reason, so a bump is a recorded decision', () => {
    for (const [name, entry] of Object.entries(readConfig())) {
      if (name.startsWith('$')) continue;
      const { why, pinned } = entry as { why?: string; pinned?: string };
      expect(pinned, `${name} has no pinned version`).toMatch(/^\d+\.\d+/);
      // A bare number with no explanation ages into a mystery the next person
      // "solves" by bumping it. The reason is what makes the pin reviewable.
      expect((why ?? '').length, `${name} has no recorded reason`).toBeGreaterThan(40);
    }
  });

  it('does not carry credentials or paths that differ per machine', () => {
    const text = readFileSync(CONFIG, 'utf8');
    expect(text).not.toMatch(/[A-Za-z]:\\\\/);
    expect(text).not.toMatch(/\/home\/|\/Users\//);
  });
});

describe('scripts/verify-gate-tools.cjs', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gate-tools-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // Only meaningful where the tools are installed; see toolchainInstalled() above.
  /**
   * AR-02: every other check here compares the pin against the INSTALLED
   * toolchain, which a CI that installs from the same pin file makes true by
   * construction. This one asks a different source — the package index — so it
   * can fail for a reason the install cannot hide.
   *
   * It exists because a pin was wrong and nobody could see it: the version was
   * looked up at `pypi.org/pypi/detect-secrets/<v>`, which 404s for any 1.5.5x —
   * those versions belong to `bc-detect-secrets`, the Bridgecrew fork that
   * checkov requires and that actually provides `detect-secrets-hook` here. The
   * upstream distribution tops out at 1.5.0. So the check has to ask about the
   * DISTRIBUTION the pin names, not the command's name — `entry.package` says
   * when they differ.
   *
   * A 404 for a specific version is an ANSWER and fails. So does being unable to
   * reach the index at all: "could not check" and "checked and fine" must not
   * print the same thing, which is the failure this PR has found in four other
   * places.
   */
  it('pins versions that actually exist on the package index', async () => {
    const config = readConfig() as Record<string, { pinned: string }>;
    const unreachable: string[] = [];
    for (const [name, entry] of Object.entries(config)) {
      if (name.startsWith('$') || !entry?.pinned) continue;
      // The config KEY is the command name (`detect-secrets`), which is not
      // always the DISTRIBUTION name: the hook is provided by the Bridgecrew fork
      // `bc-detect-secrets`, and querying the upstream name for a fork version
      // returns 404 — which is exactly the mistake that let a wrong pin stand.
      // `package` says when they differ; the key is the fallback.
      const distribution = (entry as { package?: string }).package ?? name;
      const url = `https://pypi.org/pypi/${distribution}/${entry.pinned}/json`;
      // `curl --noproxy '*'`, not `fetch`: measured on this machine, fetch honours
      // the proxy environment and every request failed, which the "unreachable"
      // branch below then read as "cannot check" — a check that ran and saw
      // nothing, reporting the same thing as a check that passed. Direct is what
      // actually reaches the index here; the runner has no proxy to bypass.
      // Bounded retry: a transient 429 or a dropped connection is not a verdict
      // about the pin. Without this, a rate-limiting index turns CI red for a
      // reason unrelated to the pins — the same class of noise this file's
      // neighbour (dependency-security) spent a whole commit removing.
      let status = 0;
      for (let attempt = 0; attempt < 3 && status === 0; attempt += 1) {
        if (attempt > 0)
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 500);
        const result = spawnSync(
          'curl',
          ['-s', '--noproxy', '*', '-o', '/dev/null', '-w', '%{http_code}', url],
          { encoding: 'utf8', timeout: 20_000 }
        );
        status = Number((result.stdout ?? '').trim());
      }
      if (!status) {
        unreachable.push(name);
        continue;
      }
      expect(
        status,
        `${name}==${entry.pinned} does not exist on PyPI (HTTP ${status}); the pin cannot be installed anywhere`
      ).toBe(200);
    }
    // "Every probe failed to connect" used to `return`, which is precisely the
    // fail-open this PR has been chasing: a check that reached nothing reported the
    // same as a check that passed. I had just written that sentence about my own
    // first attempt and then left the branch in place.
    //
    // No network here is not an answer, so it is a failure that says so. The one
    // cost is a laptop with no egress failing this suite; that is the intended
    // trade, because the alternative is a pin guard that is green on every machine
    // whose proxy happens to block pypi.org.
    expect(
      unreachable,
      `could not reach pypi.org for these packages, so their pins were NOT checked: ${unreachable.join(', ')}. This is not a pass — run it where the index is reachable.`
    ).toEqual([]);
  }, 60_000);

  // SKIPPED HERE because this machine has no pinned toolchain installed (lizard,
  // semgrep, detect-secrets). That is the guard working as designed: the two cases
  // below compare the pins against what is ACTUALLY on PATH, and with nothing on
  // PATH there is nothing to compare. The alternative — asserting against an empty
  // set — would pass while checking nothing, which is the failure this file exists
  // to catch. `scripts/verify-gate-tools.cjs` reports the same state directly.
  it.skipIf(!toolchainInstalled())('reports the real toolchain as matching', () => {
    const { code, stdout } = runVerifier();
    expect(code).toBe(0);
    expect(stdout).toMatch(/ok\s+lizard/);
    // All three gates' tools must be probed, not just the one that motivated this.
    for (const tool of ['lizard', 'semgrep', 'detect-secrets']) {
      expect(stdout).toMatch(new RegExp(`ok\\s+${tool}`));
    }
  });

  // Drift detection needs a real installed version to disagree with.
  it.skipIf(!toolchainInstalled())(
    'fails when a pinned version disagrees with what is installed',
    () => {
      const config = readConfig() as Record<string, { pinned: string }>;
      // Pretend the pin was 0.0.1 — a version no real tool reports.
      config['lizard'] = { ...config['lizard'], pinned: '0.0.1' } as { pinned: string };
      const path = join(dir, 'gate-tools.json');
      writeFileSync(path, JSON.stringify(config));

      const { code, stdout } = runVerifier(path);
      expect(code).toBe(1);
      expect(stdout).toMatch(/FAIL\s+lizard/);
      expect(stdout).toMatch(/pinned 0\.0\.1/);
    }
  );

  it('fails when a pinned tool is not installed at all', () => {
    // A tool the config names but no probe covers. This is the shape of a real
    // failure: the pin exists, the binary does not.
    const config = readConfig() as Record<string, unknown>;
    config['nonexistent-tool'] = { pinned: '9.9.9', why: 'x'.repeat(50) };
    const path = join(dir, 'gate-tools.json');
    writeFileSync(path, JSON.stringify(config));

    const { code } = runVerifier(path);
    expect(code).toBe(1);
  });

  it('exits 2, not 0, when the config cannot be read', () => {
    // "Could not check" must never be reported as a pass — the same rule the
    // secret scanners follow when their scanner is missing.
    const path = join(dir, 'broken.json');
    writeFileSync(path, '{ not json');
    const { code } = runVerifier(path);
    expect(code).toBe(2);
  });
});

// Real-world case modelled below: `semgrep` is a symlink in /usr/local/bin
// whose real script and `pysemgrep` companion live in ~/.local/bin, and PATH
// contains only the symlink directory. The verifier must resolve the realpath
// before probing or the self-reported version is an error string.
describe('console-script companions', () => {
  it('resolves a companion executable beside the real script, not the symlink dir', () => {
    // semgrep's native wrapper execs `pysemgrep`, which lives beside the real
    // console script (~/.local/bin) while PATH may only contain a symlink dir
    // (/usr/local/bin). Without resolving the realpath the probe reports an
    // error instead of a version and the pin is falsely "uncheckable".
    const dir = mkdtempSync(join(tmpdir(), 'gate-tools-companion-'));
    const base = join(dir, 'companion');
    const real = join(base, 'real');
    const link = join(base, 'link');
    const fs = require('node:fs') as typeof import('node:fs');
    fs.mkdirSync(real, { recursive: true });
    fs.mkdirSync(link, { recursive: true });
    fs.writeFileSync(
      join(real, 'lizard'),
      '#!/bin/sh\n' +
        'if companion-helper >/dev/null 2>&1; then echo 7.8.9; else echo "companion missing" >&2; exit 1; fi\n',
      { mode: 0o755 }
    );
    fs.writeFileSync(join(real, 'companion-helper'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.symlinkSync(join(real, 'lizard'), join(link, 'lizard'));
    const config = {
      lizard: { pinned: '7.8.9', package: 'lizard', why: 'x'.repeat(50) },
    };
    const configPath = join(dir, 'companion-gate-tools.json');
    writeFileSync(configPath, JSON.stringify(config));
    const { code, stdout } = runVerifier(configPath, { PATH: `${link}:/usr/bin:/bin` });
    expect(code).toBe(0);
    expect(stdout).toMatch(/ok\s+lizard/);
  });
});
