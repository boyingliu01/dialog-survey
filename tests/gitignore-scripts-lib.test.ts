import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

/**
 * @test REQ-GITIGNORE-SCRIPTS-LIB
 * @intent `.gitignore` has a `lib/` rule for the Python packaging layout, and it
 *   matched `scripts/lib/` too — so that directory's files were silently excluded
 *   from the repository while sitting on disk, and every local test passed. A
 *   clean clone then failed with ERR_MODULE_NOT_FOUND.
 *
 *   The repair is a directory-level negation (`!scripts/lib/`), not a force-add:
 *   with a force-add, the four existing files would be tracked and every NEW file
 *   there would be ignored again — the same failure, deferred.
 *
 *   This asserts the PROPERTY rather than the four files: a path that does not
 *   exist yet must already be un-ignored.
 */
describe('.gitignore keeps scripts/lib/ as a directory-level exception', () => {
  /**
   * Whether git ignores `path`, as a SEMANTIC answer rather than a raw exit code.
   *
   * `check-ignore` exits 0 when ignored, 1 when not, and >1 on its own failure —
   * so asserting `status === 1` would also accept a crashed subprocess as "not
   * ignored", which is the answer this test wants and therefore a false pass
   * (review 2). Distinguishing the two is the whole job.
   */
  const isIgnored = (path: string, gitBinary = 'git'): boolean => {
    const run = spawnSync(gitBinary, ['check-ignore', '--no-index', path], { encoding: 'utf8' });
    // `error` when the binary is absent or not executable — `status` is null in
    // that case, not a number, so the numeric guard below would let it through.
    if (run.error) {
      throw new Error(`git check-ignore could not run (${gitBinary}): ${run.error.message}`);
    }
    if (run.status !== 0 && run.status !== 1) {
      throw new Error(
        `git check-ignore failed on ${path}: status ${String(run.status)} ${run.stderr ?? ''}`
      );
    }
    return run.status === 0;
  };

  // Both assertions read the REPOSITORY, which git serves from a lock-free read —
  // so a transient non-0/non-1 status means the subprocess failed, not that the
  // pattern changed. Distinguishing the two matters: reporting "the ignore rule
  // broke" when git itself hiccuped would be a false alarm in the one test whose
  // job is to be trusted about this file.

  it('does not ignore a file in scripts/lib that has never existed', () => {
    // `--no-index` on purpose: plain `check-ignore` consults the index, so a
    // TRACKED file comes back clean whether or not the pattern matches — which
    // is the vacuous check that let the original defect look fixed.
    expect(
      isIgnored('scripts/lib/not-yet-created.mjs'),
      'scripts/lib/ is ignored again: a new helper there would never be committed, ' +
        'and every local test would still pass'
    ).toBe(false);
  });

  it('refuses to answer when git itself fails', () => {
    // AR-03: the throw branch was the one line this file relied on to tell a
    // crashed git from a real "not ignored" answer, and nothing exercised it.
    // A missing binary makes spawn fail with status null, which is exactly the
    // shape a broken environment produces.
    expect(
      () => isIgnored('scripts/lib/x.mjs', 'git-that-does-not-exist'),
      'a git failure must not be reported as a verdict about the path'
    ).toThrow(/git check-ignore could not run/);
  });

  it('still ignores the Python lib/ directory the rule was written for', () => {
    // The negation must be narrow. If it accidentally re-included every `lib/`,
    // the Python rule it exists to express would stop working.
    expect(isIgnored('lib/some-python-package/module.py')).toBe(true);
  });
});
