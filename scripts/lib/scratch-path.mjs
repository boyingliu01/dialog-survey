/**
 * Scratch-path helpers for atomic file replacement.
 *
 * Extracted from `sync-size-budget.mjs` for two reasons, both from code-walkthrough:
 *
 *   TC-01  the path generator was reachable from tests only through a
 *          `--print-temp-path` flag added to the SCRIPT, which is a test-only
 *          backdoor in the production CLI surface. Moving it to a plain module
 *          lets the test import it and leaves the script's argument parser honest.
 *   AR-01  `randomUUID()` makes the name unique but the CLAIM is atomicity, and a
 *          unique name is not the same thing. `createScratchFile` therefore claims
 *          the path with `wx` (O_EXCL) instead of assuming the name is free; the
 *          loop retries on the astronomically-unlikely collision.
 */
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, unlinkSync, writeSync } from 'node:fs';

/**
 * The scratch path for replacing `base`.
 *
 * A SIBLING of the target, never `os.tmpdir()`: `rename` cannot cross
 * filesystems, and a cross-device rename fails with EXDEV.
 *
 * @param {string} base the file being replaced
 * @returns {string} a path in the same directory
 */
export function scratchPathFor(base) {
  return `${base}.${randomUUID()}.sync-tmp`;
}

/**
 * Create a scratch file next to the target and write `content` into it.
 *
 * `openSync(path, 'wx')` fails if the path already exists, so claiming the name
 * and creating the file are ONE operation — two writers cannot both believe they
 * own the same scratch file, which a name-only scheme cannot rule out.
 *
 * Options rather than four positional parameters: `attempts` and `nextPath` exist
 * only for tests, and a call site reading `(base, content, 5, f)` says nothing
 * about which of the four is the injection seam.
 *
 * @param {object} options
 * @param {string} options.base the file being replaced
 * @param {string} options.content what to write
 * @param {number} [options.attempts] retries on collision; must be >= 1
 * @param {() => string} [options.nextPath] path source — injectable so the EEXIST
 *   retry is testable. Without it the collision branch is unreachable in a test
 *   (randomUUID never repeats), which is a TESTABILITY gap, not an untestable
 *   property.
 * @returns {string} the path created; the caller renames it over `base`
 * @throws {ScratchExhaustedError} when every candidate was already taken
 */
export function createScratchFile(options) {
  const {
    base,
    content,
    attempts = 5,
    nextPath = () => scratchPathFor(base),
    // Injected so the cleanup-failure path is observable in a test instead of
    // only on a terminal. `console.error` was the first version; a test cannot
    // assert on it, so the branch had no evidence that it reports anything.
    onCleanupFailure = (message) => console.error(message),
  } = options;
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new RangeError(`attempts must be a positive integer, got ${attempts}`);
  }

  for (let attempt = 0; attempt < attempts; attempt++) {
    const path = nextPath();
    let handle;
    try {
      handle = openSync(path, 'wx');
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
    try {
      writeSync(handle, content);
    } catch (err) {
      // A failed write leaves a ZERO-BYTE file at a claimed path (ENOSPC, EIO).
      // Close first, then release the claim — and never let the cleanup hide the
      // reason the write failed.
      try {
        closeSync(handle);
        // Only release the claim once the descriptor is actually closed. Removing
        // the path while the handle is still open orphans the descriptor on
        // platforms that defer the reclaim, so the two steps are ordered, not
        // merely adjacent.
        removeScratchFile(path);
      } catch (cleanupError) {
        // The descriptor is unusable and the file could not be removed. Reported to
        // the injected sink rather than letting it replace the reason the WRITE
        // failed — but not pretend the cleanup succeeded either.
        onCleanupFailure(
          `scratch-path: cleanup after a failed write left ${path} behind (${cleanupError.code ?? 'unknown'}): ${cleanupError.message}`
        );
      }
      throw err;
    }
    closeSync(handle);
    return path;
  }
  throw new ScratchExhaustedError(base, attempts);
}

/** Every candidate path was already occupied. */
export class ScratchExhaustedError extends Error {
  constructor(base, attempts) {
    super(`could not claim a scratch path for ${base} after ${attempts} attempt(s)`);
    this.name = 'ScratchExhaustedError';
    this.base = base;
    this.attempts = attempts;
  }
}

/** Best-effort removal, used on the failure path. */
export function removeScratchFile(path) {
  try {
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}
