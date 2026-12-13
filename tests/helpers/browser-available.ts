import { execFileSync } from 'node:child_process';

/**
 * Whether a Playwright browser can actually be launched on this machine.
 *
 * Why this exists (2026-12-07): every browser-dependent suite is written to
 * `throw` when `chromium.launch()` fails, which is correct in CI — a browser that
 * cannot start there is a broken workflow. Locally, a checkout without
 * `npx playwright install` produced nine red tests, and because Gate 5 falls back
 * to the FULL suite whenever the changed files have no directly-matching tests,
 * those nine failures blocked every commit that touched anything unrelated. A
 * gate that is red for a reason the developer cannot fix without a 177 MB download
 * is a gate people learn to bypass.
 *
 * The probe is deliberately the tool's OWN behaviour rather than a path check:
 * `npx playwright install --dry-run` lists what would be downloaded and reports an
 * empty set when everything is present. Checking `~/.cache/ms-playwright/...`
 * would pass on a machine with the archive half-extracted, and `--version` passes
 * with no browsers at all — the same "probe that reports the wrong thing" class
 * this project keeps running into.
 *
 * Returns `false` only on POSITIVE evidence that nothing is installed. Any other
 * failure (no npx, timeout, unexpected output) returns `true`, so an unreadable
 * probe can never silently disable a whole suite — the failure stays loud.
 */
export function hasPlaywrightBrowser(): boolean {
  const available = probeBrowserCache();
  // Code-walkthrough FC-04/AR-03: skipping is a LOCAL convenience, never a CI
  // behaviour. A CI runner whose browser cache is missing or misconfigured once
  // produced a green run in which zero browser tests executed, which is the
  // "check that did not run, reported as a check that passed" failure this
  // project keeps chasing. In CI the absence is therefore an ERROR that names
  // the missing artefact, not a skip.
  if (!available && isCi()) {
    throw new Error(
      [
        NO_BROWSER_REASON,
        'Refusing to skip in CI: a browser suite that does not run must not report green.',
        'Install the browser in the workflow (npx playwright install --with-deps chromium)',
        'or remove the suite from this job explicitly.',
      ].join('\n')
    );
  }
  return available;
}

/** True when a CI runner is driving the suite. */
function isCi(): boolean {
  const env = process.env;
  return env['CI'] === 'true' || env['CI'] === '1' || Boolean(env['GITHUB_ACTIONS']);
}

/** The cache probe itself: positive evidence that nothing is installed. */
export function probeBrowserCache(): boolean {
  try {
    const out = execFileSync('npx', ['playwright', 'install', '--dry-run'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 60_000,
    });
    // `--dry-run` prints one "Install location: ..." block per browser it WOULD
    // fetch. An empty list means the cache already satisfies the pinned revision.
    const wouldInstall = /Install location:/i.test(out);
    return !wouldInstall;
  } catch {
    return true;
  }
}

/**
 * Message shown when a browser suite is skipped, so the skip is never mistaken
 * for a pass. Includes the command that turns it into a real run.
 */
export const NO_BROWSER_REASON =
  'Playwright browser not installed — run `npx playwright install chromium` to execute this suite';
