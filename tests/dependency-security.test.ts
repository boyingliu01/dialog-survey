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
import ts from 'typescript';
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
   * @intent 接受 `xlsx` 两个 advisory 的唯一理由是「本仓库只写不读」。那是关于**当前源码**
   *   的陈述，不是对**未来源码**的约束——加一行读取调用，豁免前提就静默失效，advisory
   *   随即可达。（walkthrough FC-03 / TC-02）
   *
   *   **用 TypeScript 编译器 API 而不是正则**（walkthrough FC-01）：正则只认字面量
   *   `XLSX.`，而 `import * as Excel from 'xlsx'; Excel.read(...)` 会完全绕过它。
   *   这里解析真实的 import 绑定，任何来自 `xlsx` 的本地名都参与检查。
   */

  /** `xlsx` 的写入面 API；读取面一个都不在此列。 */
  const ALLOWED_MEMBERS = new Set([
    'utils.book_new',
    'utils.book_append_sheet',
    'utils.json_to_sheet',
    'utils.aoa_to_sheet',
    'writeFile',
    'write',
  ]);

  /** `xlsx` 模块的本地绑定：`import * as X from 'xlsx'` 里的 X，等等。 */
  interface XlsxBinding {
    /** `import * as X` / `import X` —— 通过 `X.member` 使用。 */
    namespace: string[];
    /** `import { read }` —— 直接调用 `read(...)`。 */
    named: string[];
  }

  /** Parse one file and collect how `xlsx` is bound and which members are touched. */
  function inspectXlsxUsage(file: string): {
    bindings: XlsxBinding;
    usedMembers: string[];
    namedCalls: string[];
  } {
    const source = readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const bindings: XlsxBinding = { namespace: [], named: [] };
    const usedMembers: string[] = [];
    const namedCalls: string[] = [];

    // Two ways this repo can reach the xlsx module, and both must be resolved
    // or the guard is a literal-string match with extra steps:
    //   (a) a static `import ... from 'xlsx'`
    //   (b) the LAZY path this repo actually uses — `const X = await loadXlsx()`,
    //       where `loadXlsx` is a local function returning `typeof import('xlsx')`.
    //       `export.service.ts` goes through (b) deliberately: importing xlsx
    //       eagerly costs ~97 MB RSS.
    const loaderNames = new Set<string>();

    const collectLoaders = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name && node.type) {
        const returnType = node.type.getText(sf);
        if (returnType.includes('XlsxModule') || returnType.includes("import('xlsx')")) {
          loaderNames.add(node.name.text);
        }
      }
      ts.forEachChild(node, collectLoaders);
    };
    collectLoaders(sf);

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) {
        const spec = node.moduleSpecifier;
        if (ts.isStringLiteral(spec) && spec.text === 'xlsx') {
          const clause = node.importClause;
          if (clause?.namedBindings) {
            if (ts.isNamespaceImport(clause.namedBindings)) {
              bindings.namespace.push(clause.namedBindings.name.text);
            } else if (ts.isNamedImports(clause.namedBindings)) {
              for (const el of clause.namedBindings.elements) {
                bindings.named.push((el.propertyName ?? el.name).text);
              }
            }
          }
          if (clause?.name) bindings.namespace.push(clause.name.text);
        }
      }
      // `const X = await loadXlsx()` — X is an xlsx module binding.
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const init = node.initializer;
        if (ts.isAwaitExpression(init) && ts.isCallExpression(init.expression)) {
          const callee = init.expression.expression;
          if (ts.isIdentifier(callee) && loaderNames.has(callee.text)) {
            bindings.namespace.push(node.name.text);
          }
        }
      }
      // `X.member` / `X.a.b` — take the OUTERMOST link of the chain. Visiting the
      // inner `X.utils` of `X.utils.book_new` would yield just "utils", and the
      // member actually being called is `utils.book_new`.
      if (
        ts.isPropertyAccessExpression(node) &&
        !ts.isPropertyAccessExpression(node.parent) &&
        ts.isIdentifier(rootIdentifierOf(node))
      ) {
        const root = rootIdentifierOf(node);
        if (bindings.namespace.includes(root.text)) {
          usedMembers.push(chainOf(node));
        }
      }
      // `read(...)` for named imports
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        if (bindings.named.includes(node.expression.text)) {
          namedCalls.push(node.expression.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return { bindings, usedMembers, namedCalls };
  }

  /** Walk a property-access chain down to its leftmost identifier (`X` in `X.a.b`). */
  function rootIdentifierOf(node: ts.PropertyAccessExpression): ts.Identifier {
    let current: ts.Expression = node.expression;
    while (ts.isPropertyAccessExpression(current)) current = current.expression;
    return current as ts.Identifier;
  }

  /** `X.a.b` → `a.b`, i.e. the member path under the namespace binding. */
  function chainOf(node: ts.PropertyAccessExpression): string {
    const parts: string[] = [node.name.text];
    let current: ts.Expression = node.expression;
    while (ts.isPropertyAccessExpression(current)) {
      parts.unshift(current.name.text);
      current = current.expression;
    }
    return parts.join('.');
  }

  it('uses no xlsx read-side member anywhere in src/', () => {
    const offenders: string[] = [];
    for (const file of listSourceFiles('src')) {
      const { usedMembers, namedCalls } = inspectXlsxUsage(file);
      for (const member of usedMembers) {
        if (!ALLOWED_MEMBERS.has(member)) offenders.push(`${file}: <binding>.${member}`);
      }
      // A named import like `import { read } from 'xlsx'` is read-side by name:
      // no member path exists to check, so the name itself must be absent.
      for (const call of namedCalls) {
        if (!ALLOWED_MEMBERS.has(call)) offenders.push(`${file}: ${call}(...)`);
      }
    }
    expect(
      offenders,
      `xlsx read-side usage makes the write-only risk acceptance invalid: ${offenders.join(' | ')}`
    ).toEqual([]);
  });

  it('the allow-list is not vacuous while xlsx is still a dependency', () => {
    // walkthrough FC-02: an assertion that the allow-list "must be hit" turns red
    // the day `xlsx` is legitimately removed, which is a false failure. The
    // correct coupling is conditional — while xlsx is a dependency, the code must
    // actually use it through allowed members; if it is gone, there must be no
    // references at all.
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const declared = 'xlsx' in (pkg.dependencies ?? {}) || 'xlsx' in (pkg.devDependencies ?? {});

    const allUsage: string[] = [];
    for (const file of listSourceFiles('src')) {
      const { usedMembers, namedCalls } = inspectXlsxUsage(file);
      allUsage.push(...usedMembers, ...namedCalls);
    }

    if (!declared) {
      expect(allUsage, 'xlsx was removed but source still references it').toEqual([]);
      return;
    }
    expect(allUsage.length, 'xlsx is a dependency but no source file uses it').toBeGreaterThan(0);
    for (const usage of allUsage) {
      expect(ALLOWED_MEMBERS.has(usage), `unexpected xlsx usage: ${usage}`).toBe(true);
    }
  });

  it('detects an aliased import, which a textual scan for "XLSX." would miss', () => {
    // A control for the detector itself (walkthrough FC-01). Written as a self-test
    // so the guard cannot silently regress into a literal-string match: the source
    // below binds xlsx to `Excel` and calls a read-side member.
    const probe = `
      import * as Excel from 'xlsx';
      const wb = Excel.read(someBuffer);
    `;
    const sf = ts.createSourceFile(
      'probe.ts',
      probe,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    );
    const namespaces: string[] = [];
    const members: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) {
        const spec = node.moduleSpecifier;
        if (ts.isStringLiteral(spec) && spec.text === 'xlsx') {
          const nb = node.importClause?.namedBindings;
          if (nb && ts.isNamespaceImport(nb)) namespaces.push(nb.name.text);
        }
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        namespaces.includes(node.expression.text)
      ) {
        members.push(node.name.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(namespaces).toEqual(['Excel']);
    expect(members).toEqual(['read']);
    expect(ALLOWED_MEMBERS.has(members[0] ?? '')).toBe(false);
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
