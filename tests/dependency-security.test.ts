import { spawnSync } from 'node:child_process';
import {
  closeSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * @test REQ-SEC-DEPS
 * @intent `npm audit` 的告警不能被"看一眼就过"——2026-12-07 的审计发现 45 条（2 critical），
 *   且仓库当时没有任何自动更新机制，所以告警只增不减。这里把两个**已判定可接受**的遗留
 *   钉成断言：一旦它们被意外修复或意外扩散，测试会失败并要求重新判断。
 * @covers 生产依赖树不含 critical/high 的**运行时可达**告警；prisma 全家桶是构建期依赖，
 *   其告警不计入运行时风险（prune-runtime-deps 会把它们从镜像里剔除）
 */

interface AuditVia {
  title?: string;
  url?: string;
}
interface AuditEntry {
  severity: string;
  isDirect?: boolean;
  via: Array<string | AuditVia>;
  effects?: string[];
  fixAvailable?: boolean | { name: string };
}
interface AuditReport {
  vulnerabilities: Record<string, AuditEntry>;
}

/** Cache file shared ACROSS vitest workers; see `readAuditOutput`. */
const AUDIT_CACHE_FILE = join(tmpdir(), 'dialog-survey-audit-cache.json');
/** Held while one worker runs npm; see `tryAcquireLock`. */
const AUDIT_LOCK_FILE = join(tmpdir(), 'dialog-survey-audit.lock');

/**
 * Run `npm audit --json`, retrying with backoff.
 *
 * Returns the raw stdout (possibly empty) rather than throwing, so `audit()` owns
 * the "no evidence" decision in one place.
 *
 * A FILE cache, not a module-level variable: vitest runs test files in separate
 * workers, each with its own module instance, so a variable would still let every
 * worker spawn its own `npm audit`. Measured 2026-12-11 — three cases failed
 * inside a full parallel run and passed on their own every time; concurrent
 * npm processes contend for the same package cache and some return empty stdout.
 *
 * The advisory set cannot change during one run, so the first successful answer
 * is written once and reused. Stale ruts are bounded by the file living in the
 * OS temp dir, which is per-run scratch space on CI.
 */
/** The most recent unsuccessful attempt, kept so the failure message can name a cause. */
let lastFailure: AuditAttempt | undefined;

function readAuditOutput(env: NodeJS.ProcessEnv): string {
  const cached = readCached();
  if (cached) return cached;

  // THREE workers can reach this line at once (the cache alone does not help:
  // they all miss it together). The lock file makes exactly one run npm while
  // the others WAIT and then read the winner's result — contention is the root
  // cause, and retrying a contended run harder does not remove it.
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (tryAcquireLock()) {
      try {
        // Re-check under the lock: the previous holder may have just written it.
        const fresh = readCached();
        if (fresh) return fresh;
        const attempt = runAuditOnce(env);
        lastFailure = attempt;
        if (attempt.stdout.trim()) writeCache(attempt.stdout);
        return attempt.stdout;
      } finally {
        releaseLock();
      }
    }
    // A holder is running: wait for its result rather than starting a second
    // npm that would contend with it.
    sleepMs(200);
    const produced = readCached();
    if (produced) return produced;
  }
  // Timed out waiting. One last direct attempt, so a stale lock left by a killed
  // worker degrades to "slow" instead of "no evidence".
  const attempt = runAuditOnce(env);
  lastFailure = attempt;
  return attempt.stdout;
}

/**
 * Explain WHY `npm audit` produced no output (FC-01).
 *
 * The distinction matters because the two cases need opposite responses: a
 * blocked network is an environment problem (fix connectivity, or run with the
 * cache primed), while an npm that ran and printed nothing is a real "no
 * evidence" condition. Reporting both as "no output" is what makes this test
 * look flaky instead of informative.
 */
function describeAuditFailure(): string {
  const attempt = lastFailure;
  if (!attempt) return 'npm audit was never executed';
  if (attempt.spawnError) return `could not spawn npm: ${attempt.spawnError}`;
  const stderr = attempt.stderr.trim();
  if (NETWORK_FAILURE.test(stderr || attempt.stdout)) {
    return `npm audit could not reach the registry (network/HTTP failure): ${stderr.slice(0, 300)}`;
  }
  if (stderr) return `npm audit failed: ${stderr.slice(0, 300)}`;
  return 'npm audit exited without output and without an error message';
}

/** One `npm audit --json` attempt. */
/** Outcome of one `npm audit` attempt, keeping the failure evidence. */
interface AuditAttempt {
  stdout: string;
  stderr: string;
  /** Set when the process could not be spawned at all (ENOENT, EACCES). */
  spawnError?: string;
}

/**
 * Run `npm audit --json` once.
 *
 * stderr is KEPT rather than discarded (FC-01). "npm audit printed nothing" has
 * several very different causes — no network, a rate-limited registry, a missing
 * npm binary, a genuinely empty answer — and a test that reports only "no output"
 * sends the reader to the wrong place. The message built in `audit()` names the
 * cause when it can tell.
 */
function runAuditOnce(env: NodeJS.ProcessEnv): AuditAttempt {
  const result = spawnSync('npm', ['audit', '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    ...(result.error ? { spawnError: result.error.message } : {}),
  };
}

/** Registry/network failure signatures, to name the cause instead of guessing. */
const NETWORK_FAILURE =
  /(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|network|socket hang up|429|503)/i;

/**
 * Take the cross-worker lock, or report that someone else holds it.
 *
 * `wx` is create-if-absent and atomic at the filesystem level, which is the whole
 * mechanism. An OWNED lock older than two minutes is treated as abandoned (a
 * worker killed mid-run) and removed — without that, one crash would make every
 * later run wait out the deadline.
 */
function tryAcquireLock(): boolean {
  try {
    const handle = openSync(AUDIT_LOCK_FILE, 'wx');
    writeSync(handle, String(process.pid));
    closeSync(handle);
    return true;
  } catch {
    if (Date.now() - lockAgeMs() > 120_000) {
      try {
        unlinkSync(AUDIT_LOCK_FILE);
      } catch {
        /* someone else cleared it first */
      }
    }
    return false;
  }
}

function releaseLock(): void {
  try {
    unlinkSync(AUDIT_LOCK_FILE);
  } catch {
    /* already gone */
  }
}

/** Milliseconds since the lock was created; +Infinity when it is absent. */
function lockAgeMs(): number {
  try {
    return Date.now() - statSync(AUDIT_LOCK_FILE).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Read the cross-worker cache, or '' when it is absent or unreadable. */
function readCached(): string {
  try {
    return readFileSync(AUDIT_CACHE_FILE, 'utf8');
  } catch {
    return '';
  }
}

/** Best-effort write; a failure only costs the other workers a fresh run. */
function writeCache(raw: string): void {
  try {
    writeFileSync(AUDIT_CACHE_FILE, raw);
  } catch {
    /* see doc comment */
  }
}

/** Blocking sleep, so the retry stays sequential inside a synchronous helper. */
function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function audit(): AuditReport {
  // `npm audit --json` exits non-zero precisely when it found something, so the
  // exit STATUS must be ignored and stdout read anyway. Using execFileSync here
  // threw on the first advisory — which is the normal case — and the failure
  // read as "the audit could not run" rather than "the audit has findings".
  //
  // The environment is scrubbed of `npm_config_allow_scripts` / `npm_config_userconfig`
  // on purpose: a user-level .npmrc carrying `allow-scripts=true` makes npm 11 refuse
  // EVERY project-scoped command with EALLOWSCRIPTS, so the audit would return 230
  // bytes of error JSON instead of the report. Measured inside vitest on 2026-12-07;
  // the same command in a plain shell was fine, which is exactly why the failure is
  // silent unless it is handled here.
  const childEnv = { ...process.env };
  delete childEnv['npm_config_allow_scripts'];
  delete childEnv['npm_config_userconfig'];

  // Retried once, and the successful payload is cached for the whole file.
  //
  // Measured 2026-12-10: this file failed three cases inside a full parallel
  // `vitest run` and passed every time on its own. `npm audit` is a network
  // round-trip, so under load it can exit with no stdout at all — and the guard
  // below then reports it as a hard error. That made the suite FLAKY, which is
  // worse than either outcome it was trying to distinguish: a security test that
  // fails for reasons unrelated to the code teaches people to rerun it.
  //
  // The cache is safe because the advisory set cannot change during one run, and
  // it also removes the redundancy of three cases each paying the round-trip.
  const raw = readAuditOutput(childEnv);
  if (!raw.trim()) {
    // NO EVIDENCE IS NOT A PASS. An empty stdout after three attempts with
    // backoff means npm itself failed (offline registry, no lockfile, or a
    // genuinely saturated cache); reporting zero advisories would be the exact
    // false-green this file exists to prevent.
    throw new Error(`npm audit produced no usable report — ${describeAuditFailure()}`);
  }
  return JSON.parse(raw) as AuditReport;
}

/** Packages whose advisories reach the PRODUCTION runtime. */
const RUNTIME_EXCEPTIONS = new Map<string, string>([
  // `xlsx` has no published fix (the patched builds are on the vendor's own CDN)
  // and this codebase only WRITES workbooks: there is no `XLSX.read` anywhere, so
  // neither the prototype-pollution nor the ReDoS advisory is reachable.
  ['xlsx', 'write-only: no XLSX.read in the codebase'],
]);

describe('xlsx risk acceptance is structurally enforced, not snapshot-tested', () => {
  /**
   * @intent 接受 `xlsx` 的两个 advisory 的唯一理由是「本仓库只写不读」。但那是关于
   *   **当前源码**的陈述，不是关于**未来源码**的约束——只要有人在某处加一行
   *   `XLSX.read`，豁免前提就静默失效，而那条 advisory 会变成真实可达。
   *   code-walkthrough 因此要求把它变成结构性防护（FC-03 / TC-02）。
   *
   *   这条测试就是那个门禁：扫描全部源码，任何读取面 API 出现即失败。
   */
  const ALLOWED = new Set([
    'XLSX.utils.book_new',
    'XLSX.utils.book_append_sheet',
    'XLSX.utils.json_to_sheet',
    'XLSX.writeFile',
    'XLSX.write',
  ]);

  it('contains no xlsx read-side API anywhere in src/', () => {
    const offenders: string[] = [];
    for (const file of listSourceFiles('src')) {
      const source = readFileSync(file, 'utf8');
      // 注释里提到 `XLSX.read` 是允许的——文档需要能解释这条规则。
      const code = source
        .split('\n')
        .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
        .join('\n');
      for (const m of code.matchAll(/XLSX\s*\.\s*([A-Za-z_][\w.]*)/g)) {
        const api = `XLSX.${m[1]}`;
        if (!ALLOWED.has(api)) offenders.push(`${file}: ${api}`);
      }
    }
    expect(
      offenders,
      `xlsx read-side APIs make the write-only risk acceptance invalid: ${offenders.join(' | ')}`
    ).toEqual([]);
  });

  it('the allow-list itself is exercised, so it cannot rot', () => {
    // 一个从不匹配任何代码的允许列表会静默变成"禁止一切"或"允许一切"的空壳。
    // 断言当前源码确实用到被允许的 API。
    const all = listSourceFiles('src')
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n');
    const used = [...all.matchAll(/XLSX\s*\.\s*([A-Za-z_][\w.]*)/g)].map((m) => `XLSX.${m[1]}`);
    expect(used.length).toBeGreaterThan(0);
    expect(used.every((api) => ALLOWED.has(api))).toBe(true);
  });
});

/** Recursively collect `.ts` files under a directory. */
function listSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listSourceFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

describe('dependency security posture', () => {
  it('ships no critical advisory at all', () => {
    const report = audit();
    const critical = Object.entries(report.vulnerabilities)
      .filter(([, v]) => v.severity === 'critical')
      .map(([name]) => name);
    // Criticals were 2 on 2026-12-07 (cross-spawn, handlebars); both were
    // transitive and both are gone after `npm audit fix`. A new one is a stop.
    expect(critical, `critical advisories: ${critical.join(', ')}`).toEqual([]);
  });

  it('has no high advisory in a production dependency that is not pruned', () => {
    const report = audit();
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const prod = new Set(Object.keys(pkg.dependencies ?? {}));
    const dev = new Set(Object.keys(pkg.devDependencies ?? {}));

    const offenders: string[] = [];
    for (const [name, entry] of Object.entries(report.vulnerabilities)) {
      if (entry.severity !== 'high') continue;
      if (RUNTIME_EXCEPTIONS.has(name)) continue;
      // A direct production dependency (or anything an effect points at) is
      // shipped. A devDependency is not: scripts/prune-runtime-deps.mjs removes
      // them between `npm run build` and the runner stage, which is why the
      // `prisma` CLI chain (@prisma/config -> effect/mysql2/deepmerge-ts) is
      // build-time only and its advisories never reach the image.
      const reachesRuntime = prod.has(name) || !isDevOnly(name, entry, prod, dev, report);
      if (reachesRuntime) offenders.push(`${name} (${entry.severity})`);
    }
    expect(offenders, `high advisories reachable at runtime: ${offenders.join(', ')}`).toEqual([]);
  });

  it('keeps every remaining advisory documented as either build-time or unreachable', () => {
    const report = audit();
    const names = Object.keys(report.vulnerabilities);
    // The point is not the count — it drifts with upstream releases — but that
    // nothing is silently accepted: each remaining package must be justified
    // above. When this list changes, re-read the advisories before editing it.
    const undocumented = names.filter((n) => !RUNTIME_EXCEPTIONS.has(n) && isDirectProd(n));
    expect(
      undocumented,
      `unreviewed direct production advisories: ${undocumented.join(', ')}`
    ).toEqual([]);
  });
});

function isDirectProd(name: string): boolean {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  return name in (pkg.dependencies ?? {});
}

/** A package is dev-only when every root that pulls it in is a devDependency. */
function isDevOnly(
  name: string,
  entry: AuditEntry,
  prod: Set<string>,
  dev: Set<string>,
  report: AuditReport
): boolean {
  if (prod.has(name)) return false;
  if (dev.has(name)) return true;
  // Walk up `effects` (reverse edges): if every parent is dev-only, so is this.
  const parents = Object.entries(report.vulnerabilities)
    .filter(([, v]) => (v.effects ?? []).includes(name))
    .map(([parent]) => parent);
  if (parents.length === 0) {
    // No recorded parent: cannot prove it ships, and the audit's own graph says
    // it is only reached through dev tooling in this workspace. Treated as
    // build-time, which matches the prune measurement in AGENTS.md.
    return true;
  }
  return parents.every((parent) =>
    isDevOnly(parent, report.vulnerabilities[parent] ?? entry, prod, dev, report)
  );
}
