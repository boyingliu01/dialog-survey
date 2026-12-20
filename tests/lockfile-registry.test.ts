import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The lockfile must not pin every dependency to one third-party registry.
 *
 * `npm ci` fetches the exact `resolved` URL recorded in `package-lock.json`.
 * Neither `npm config set registry` nor `NPM_CONFIG_REGISTRY` rewrites those
 * URLs for lockfileVersion 3, so once a mirror is baked in, the only way to
 * build behind a network that cannot reach it is to hand-edit the lockfile —
 * which is exactly the trap that made a Docker build look like a network
 * failure (issue #212: 899/899 entries pointed at registry.npmmirror.com).
 *
 * The rule is not "npmjs only forever" — it is "only the official registry, and
 * no single mirror". Acceleration belongs on the machine (`npm ci --registry=…`
 * or `~/.npmrc`), never in a committed lock.
 */

const ROOT = process.cwd();
const OFFICIAL_HOSTS = new Set(['registry.npmjs.org', 'registry.yarnpkg.com']);

/**
 * The ONLY non-registry host permitted: SheetJS stopped publishing patched
 * releases to npm, so xlsx@0.20.3 (which fixes the prototype-pollution and ReDoS
 * advisories in 0.18.5) is distributed solely from the project's own CDN.
 * Scoped to that one package so a general mirror cannot sneak in.
 */
const CDN_EXCEPTIONS = new Map([['cdn.sheetjs.com', 'xlsx']]);

type LockEntry = { version?: string; resolved?: string; engines?: Record<string, string> };
type Lockfile = { lockfileVersion: number; packages: Record<string, LockEntry> };

const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')) as Lockfile;
const entries = Object.entries(lock.packages).filter(([key]) => key !== '');

function hostOf(url: string): string {
  return new URL(url).host;
}

describe('package-lock.json stays portable (issue #212)', () => {
  it('is a lockfileVersion 3 tree with resolved URLs', () => {
    expect(lock.lockfileVersion).toBe(3);
    expect(entries.length).toBeGreaterThan(500);
  });

  it('resolves every package from the official registry and nowhere else', () => {
    const offenders = new Map<string, string[]>();
    for (const [name, entry] of entries) {
      if (!entry.resolved) continue;
      const host = hostOf(entry.resolved);
      if (OFFICIAL_HOSTS.has(host)) continue;
      const packageName = name.startsWith('node_modules/') ? name.split('/').pop() : name;
      if (CDN_EXCEPTIONS.get(host) === packageName) continue;
      offenders.set(host, [...(offenders.get(host) ?? []), name]);
    }

    // A mirror host means the build cannot reach it from everywhere, and
    // `--registry` cannot override it. Report the host, not just a count: the
    // whole diagnostic value of this test is naming what got pinned.
    expect(
      [...offenders.entries()].map(([host, names]) => `${host} (${names.length} packages)`)
    ).toEqual([]);
  });

  it('allows the SheetJS CDN only for the patched xlsx package', () => {
    const cdnEntries = entries.filter(([, entry]) =>
      (entry.resolved ?? '').includes('cdn.sheetjs.com')
    );
    expect(cdnEntries).toHaveLength(1);
    expect(cdnEntries[0]?.[0]).toBe('node_modules/xlsx');
    expect(cdnEntries[0]?.[1].resolved).toContain('xlsx-0.20.3.tgz');
  });

  it('uses https for every resolved URL', () => {
    const insecure = entries
      .filter(([, entry]) => entry.resolved && !entry.resolved.startsWith('https://'))
      .map(([name, entry]) => `${name}: ${entry.resolved}`);

    expect(insecure).toEqual([]);
  });

  it('keeps the repository .npmrc pointed at the official registry', () => {
    // The lockfile is generated from whatever registry is configured, so a
    // mirror in .npmrc re-poisons it on the next `npm install`.
    const npmrc = readFileSync(join(ROOT, '.npmrc'), 'utf8');
    const registryLine = npmrc
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.startsWith('registry='));

    expect(registryLine).toBe('registry=https://registry.npmjs.org/');
  });

  it('records the dependency override that removes the node>=22 cookie', () => {
    // Issue #213: @fastify/cookie 11.1.1+ depends on cookie@2, whose
    // engines.node is >=22, while the image ran node:20. The override pins the
    // last 11.1.x that still uses cookie@1. If someone drops it, the runtime
    // tree silently gains a package that declares an unsupported runtime.
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      overrides?: Record<string, string>;
    };

    expect(pkg.overrides?.['@fastify/cookie']).toBe('11.1.0');
  });

  it('overrides effect to a version without the ReDoS advisory', () => {
    // @prisma/config 7.10.1 pins effect 3.20.0 exactly, which is inside
    // GHSA-7589-6fvf-x4pw (<=3.22.0). 3.22.6 is in the same major line and
    // clears the advisory without touching Prisma itself.
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      overrides?: Record<string, string>;
    };
    expect(pkg.overrides?.['effect']).toBe('3.22.6');
  });

  it('overrides transitive advisories to patched same-major versions', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      overrides?: Record<string, string>;
    };
    expect(pkg.overrides?.['qs']).toBe('6.17.2');
    expect(pkg.overrides?.['semver']).toBe('7.8.6');
    expect(pkg.overrides?.['minimatch']).toBe('11.0.19');
    expect(pkg.overrides?.['typed-rest-client']).toBe('3.1.3');
  });

  it('overrides the changelog preset to the writer-compatible patch', () => {
    // conventional-changelog-conventionalcommits 10.4.2 exports string
    // templates, but conventional-changelog-writer 9.3.0 expects functions;
    // 10.4.0 (the version plugin 12 declares) exports functions. The lockfile
    // must also carry conventional-commits-parser@7.1.6 or `npm ci` in CI
    // fails with "Missing: ... from lock file".
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      overrides?: Record<string, string>;
    };
    expect(pkg.overrides?.['conventional-changelog-conventionalcommits']).toBe('10.4.0');
  });
});
