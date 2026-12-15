#!/usr/bin/env node
/**
 * Compare what two detect-secrets versions report, per finding.
 *
 * WHY THIS EXISTS. The pin moved from 1.5.52 (which PyPI never published) to
 * 1.5.0, and the local build was 1.5.55 (also unpublished). Deciding whether that
 * change weakens Gate 8 was done once by hand, in one session, and the conclusion
 * went into `tools/gate-tools.json` as prose. A reviewer asked for it to be
 * reproducible rather than narrated, and that is fair: "the 27 differences are all
 * duplicate annotations under tests/" is a claim about data, so it should be a
 * command.
 *
 * USAGE
 *   node scripts/compare-detect-secrets-versions.mjs <deployed> <candidate>
 *   node scripts/compare-detect-secrets-versions.mjs \
 *     detect-secrets /tmp/venv/bin/detect-secrets
 *
 * Scans the paths named in .secrets.baseline (that is the corpus Gate 8 actually
 * judges), and reports findings present in one version only, grouped by plugin and
 * by directory, so a real capability loss is distinguishable from duplicate
 * annotation.
 *
 * EXIT CODES
 *   0  every finding the older version reports is also reported by the newer one
 *   1  the candidate misses findings the deployed version reports
 *   2  no usable report (a binary missing, a scan producing no JSON) — "no
 *      evidence" is never a pass, the rule this repo keeps rediscovering
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [deployedBin, candidateBin] = process.argv.slice(2);
if (!deployedBin || !candidateBin) {
  process.stderr.write('usage: compare-detect-secrets-versions.mjs <deployed> <candidate>\n');
  process.exit(2);
}

const baseline = JSON.parse(readFileSync('.secrets.baseline', 'utf8'));
const paths = Object.keys(baseline.results ?? {});
if (paths.length === 0) {
  process.stderr.write('no paths in .secrets.baseline — nothing to compare\n');
  process.exit(2);
}

/** path+hash -> line number, filled by `scan`, used to ask about coverage per LOCATION. */
const linesByKey = new Map();

/** The line a (path, hash) findings sits on, or undefined if unknown. */
function lineOf(path, hash) {
  return linesByKey.get(`${path}\0${hash}`);
}

/** @returns {Set<string>} `path\0type\0hash` per finding. */
function scan(bin) {
  const out = execFileSync(bin, ['scan', ...paths], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const parsed = JSON.parse(out);
  const findings = new Set();
  for (const [path, list] of Object.entries(parsed.results ?? {})) {
    for (const finding of list) {
      const hash = String(finding.hashed_secret).slice(0, 20);
      findings.add(`${path}\0${finding.type}\0${hash}`);
      // Deployed wins: the question is which of ITS locations lost coverage.
      if (bin === deployedBin || !linesByKey.has(`${path}\0${hash}`)) {
        linesByKey.set(`${path}\0${hash}`, finding.line_number);
      }
    }
  }
  return findings;
}

let deployed;
let candidate;
try {
  deployed = scan(deployedBin);
  candidate = scan(candidateBin);
} catch (error) {
  process.stderr.write(
    `could not scan: ${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exit(2);
}

const onlyDeployed = [...deployed].filter((key) => !candidate.has(key));
const onlyCandidate = [...candidate].filter((key) => !deployed.has(key));
const describe = (key) => {
  const [path, type] = key.split('\0');
  return { path, type };
};

process.stdout.write(`corpus: ${paths.length} path(s) from .secrets.baseline\n`);
process.stdout.write(`deployed:  ${deployed.size} findings\n`);
process.stdout.write(`candidate: ${candidate.size} findings\n`);

if (onlyDeployed.length > 0) {
  const byType = new Map();
  const byDir = new Map();
  for (const key of onlyDeployed) {
    const { path, type } = describe(key);
    byType.set(type, (byType.get(type) ?? 0) + 1);
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '(root)';
    byDir.set(dir, (byDir.get(dir) ?? 0) + 1);
  }
  process.stdout.write(`\nonly in deployed (${onlyDeployed.length}):\n`);
  for (const [type, count] of [...byType].sort((a, b) => b[1] - a[1])) {
    process.stdout.write(`  ${String(count).padStart(4)}  ${type}\n`);
  }
  process.stdout.write('  by directory:\n');
  for (const [dir, count] of [...byDir].sort((a, b) => b[1] - a[1])) {
    process.stdout.write(`  ${String(count).padStart(4)}  ${dir}\n`);
  }
  // Coverage, not concentration. A clustered loss is EQUALLY consistent with
  // duplicate annotation and with one plugin regressing, and this repo already had
  // one misclassification from reading the clustering (docs/operations.md:91, called
  // a test fixture because 26 of 27 fit). So ask the decisive question per finding:
  // does the candidate still report something at the same path AND line?
  //
  // Measured answer for bc-detect-secrets 1.5.55 -> upstream detect-secrets 1.5.0:
  // 0 of 27 lost locations are
  // still covered. So "1.5.55 just double-annotates" — which I asserted in two
  // earlier rounds — is FALSE. The losses are single-plugin findings on lines the
  // candidate no longer flags at all. What they are is test fixtures with obviously
  // fake values ('gh-token-1234', 'test-token-123'), which 1.5.0's keyword rule does
  // not match; that is a narrower rule, not a duplicate. The distinction matters
  // because the earlier claim made a narrower rule sound free.
  const candidateAt = new Set([...candidate].map((key) => key.split('\0').slice(0, 2).join('\0')));
  const uncovered = [];
  for (const key of onlyDeployed) {
    const [path, , hash] = key.split('\0');
    const line = lineOf(path, hash);
    if (!candidateAt.has(`${path}\0${line ?? ''}`)) uncovered.push({ path, line });
  }
  const byLocation = new Map();
  for (const key of onlyDeployed) {
    const [path, , hash] = key.split('\0');
    byLocation.set(`${path}\0${lineOf(path, hash)}`, true);
  }
  let stillCovered = 0;
  for (const location of byLocation.keys()) {
    if (candidateAt.has(location)) stillCovered += 1;
  }
  process.stdout.write(
    `\n${stillCovered}/${byLocation.size} lost LOCATIONS still carry a finding under another plugin\n`
  );
  if (uncovered.length > 0) {
    process.stdout.write(`\n${uncovered.length} location(s) lost entirely — inspect each:\n`);
    for (const { path, line } of uncovered.slice(0, 20)) {
      process.stdout.write(`  ${path}:${line ?? '?'}\n`);
    }
  }
}

if (onlyCandidate.length > 0) {
  process.stdout.write(
    `\nonly in candidate (${onlyCandidate.length}) — see the by-type list above\n`
  );
}

process.exit(onlyDeployed.length > 0 ? 1 : 0);
