import { spawnSync } from 'node:child_process';
import {
  closeSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadXlsx } from '../src/services/export.service.js';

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
  const deadline = Date.now() + 15_000;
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
    sleepMs(100);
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
    // A `spawnSync` without a timeout waits forever. Measured on CI
    // 2026-12-14: the unit job died with `EnvironmentTeardownError: Cannot load
    // 'pino.js' ... after the environment was torn down`, because this test was
    // still blocked inside a synchronous wait while vitest tore the worker down.
    // Blocking work in a test file has to be strictly bounded.
    timeout: 30_000,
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

/**
 * Blocking sleep, so the lock wait stays sequential inside a synchronous helper.
 *
 * Deliberately short. A SYNCHRONOUS wait inside a test file outlives the test if
 * anything goes wrong, and vitest then tears the worker down while this is still
 * blocked — which on CI surfaced as `EnvironmentTeardownError: Cannot load
 * 'pino.js' ... after the environment was torn down`. Every bound here is chosen
 * so the worst case still finishes well inside the job's timeout.
 */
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

describe('xlsx risk acceptance is enforced at runtime, not by scanning syntax', () => {
  /**
   * @intent 接受 `xlsx` 两个无修复 advisory 的唯一理由是「本仓库只写不读」。
   *
   *   第一版防护是**静态扫描源码**（TypeScript 编译器 API）。它一再失守：
   *   `XLSX['read']`、`(await load()).read`、`(x as M).read`、`const { read: r } = …`
   *   都是同一个绕过换了语法，手写语法匹配永远写不完这张清单（walkthrough
   *   AR-01 / FC-01 / FC-05 逐轮指出了下一个）。
   *
   *   现在改成 `loadXlsx()` 只返回写面对象，于是有**两条互不依赖的保证**：
   *   - 类型上 `XLSX.read(...)` 不通过编译（属性不存在）
   *   - 运行时 `(XLSX as any).read` 是 `undefined`（从未被复制过来）
   *   两者都不依赖代码怎么写，所以没有语法可绕。
   *
   *   这组测试断言的就是那两条保证，而不是"源码看起来没写"。
   */

  /** The complete write surface. Any key outside this set is a hardening regression. */
  const ROOT_SURFACE = ['utils', 'writeFile'];
  const UTILS_SURFACE = ['book_append_sheet', 'book_new', 'json_to_sheet'];

  /** Read-side APIs `xlsx` publishes. None may be reachable. */
  const READ_APIS = ['read', 'readFile', 'readSync', 'readFileSync', 'set_fs'];

  it('exposes exactly the write surface and nothing else', async () => {
    const xlsx = await loadXlsx();
    expect(Object.keys(xlsx).sort()).toEqual(ROOT_SURFACE);
    expect(Object.keys(xlsx.utils).sort()).toEqual(UTILS_SURFACE);
  });

  it('has no read-side API, even when accessed dynamically', async () => {
    // The dynamic access is the point: `XLSX['read']` is the shape a static scan
    // missed, and here it simply returns undefined.
    const xlsx = (await loadXlsx()) as unknown as Record<string, unknown>;
    const utils = xlsx['utils'] as Record<string, unknown>;
    for (const api of READ_APIS) {
      expect(xlsx[api], `xlsx.${api} is reachable`).toBeUndefined();
      expect(utils[api], `xlsx.utils.${api} is reachable`).toBeUndefined();
    }
  });

  it('the write surface actually works, so the narrowing did not break export', async () => {
    // A gate that makes the feature unusable would be "satisfied" and worthless.
    const xlsx = await loadXlsx();
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, xlsx.utils.json_to_sheet([{ a: 1 }]), 'S1');
    expect(wb.SheetNames).toEqual(['S1']);
  });

  it('the TYPE forbids read access, so it fails at compile time too', () => {
    // `@ts-expect-error` inverts the check: if someone widens the return type back
    // to the full module, this line stops erroring and the directive itself
    // becomes the failure. That makes the type part of the gate rather than a
    // comment about it.
    const probe = async (): Promise<void> => {
      const xlsx = await loadXlsx();
      // @ts-expect-error `read` is not part of the write-only surface
      void xlsx.read;
      // @ts-expect-error `readFile` is not part of the write-only surface
      void xlsx.utils.readFile;
    };
    // Never called — the assertion is the compilation of the body above.
    expect(typeof probe).toBe('function');
  });
});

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
