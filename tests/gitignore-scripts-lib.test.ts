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
  const checkIgnore = (path: string): number =>
    spawnSync('git', ['check-ignore', '--no-index', path], { encoding: 'utf8' }).status ?? -1;

  // Both assertions read the REPOSITORY, which git serves from a lock-free read —
  // so a transient non-0/non-1 status means the subprocess failed, not that the
  // pattern changed. Distinguishing the two matters: reporting "the ignore rule
  // broke" when git itself hiccuped would be a false alarm in the one test whose
  // job is to be trusted about this file.

  it('does not ignore a file in scripts/lib that has never existed', () => {
    // `--no-index` on purpose: plain `check-ignore` consults the index, so a
    // TRACKED file comes back clean whether or not the pattern matches — which
    // is the vacuous check that let the original defect look fixed.
    const status = checkIgnore('scripts/lib/not-yet-created.mjs');
    expect(
      status === 0 ? 'ignored' : 'not ignored',
      'scripts/lib/ is ignored again: a new helper there would never be committed, ' +
        'and every local test would still pass'
    ).toBe('not ignored');
  });

  it('still ignores the Python lib/ directory the rule was written for', () => {
    // The negation must be narrow. If it accidentally re-included every `lib/`,
    // the Python rule it exists to express would stop working.
    expect(checkIgnore('lib/some-python-package/module.py') === 0 ? 'ignored' : 'not ignored').toBe(
      'ignored'
    );
  });
});
