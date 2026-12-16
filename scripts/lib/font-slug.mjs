/**
 * Repository-slug resolution for the font fetch hint.
 *
 * Extracted from `verify-font-asset.mjs` because importing that script EXECUTES
 * it — it ends in `process.exit` — so the logic could not be tested at all. A
 * nine-round history of this hint regressing under refactors is the argument for
 * having the invariant in a test rather than in a comment: the comment claiming
 * "slug bugs propagate" was true of the code and proved by nothing.
 */
/**
 * Upstream repository, used when the remote cannot be trusted (no git, malformed
 * URL, or a non-GitHub host).
 *
 * A named constant rather than three copies of the same literal scattered through
 * the function: the value is one fact, and it appears in the printed hint as well
 * as in the fallback, so the two must not drift.
 */
export const UPSTREAM_SLUG = 'boyingliu01/dialog-survey';

/**
 * Resolve the repository slug from a remote URL.
 *
 * Exported so the "a bug here must PROPAGATE, not degrade to the fallback"
 * invariant is a TEST rather than a sentence. It takes `slugFn` for exactly that:
 * a test can pass a function that throws and assert the throw escapes. Without
 * that seam the guarantee was verified once by manual injection and could regress
 * under any future refactor that moved a line into the try block.
 *
 * @param {string} url the remote URL
 * @param {(host: string, path: string) => string | undefined} [slugFn]
 * @returns {string} owner/repo, or the upstream slug
 */
export function resolveSlugFrom(url, slugFn = slugOf) {
  // scp-like: git@github.com:owner/repo.git  (a colon, but no scheme)
  const scp = /^[^@/]+@([^:/]+):(.+)$/.exec(url);
  if (scp) return slugFn(scp[1], scp[2]) ?? UPSTREAM_SLUG;

  // Everything else: let the URL parser handle scheme, port and credentials.
  //
  // The try/catch covers ONLY the construction. `instanceof TypeError` was the
  // first attempt at narrowing and was wrong: `slugOf` throws TypeError for its
  // own bugs too, so those would still be degraded to UPSTREAM_SLUG — silently,
  // forever. The fix is SCOPE, not exception class, and this function is exported
  // so the invariant is covered by a test instead of by this comment.
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    // An unparseable remote is not something the operator can act on; the hint
    // still works, pointing at upstream.
    return UPSTREAM_SLUG;
  }
  return slugFn(parsed.hostname, parsed.pathname) ?? UPSTREAM_SLUG;
}

/** Extract owner/repo from a github.com host and path. */
export function slugOf(host, path) {
  if (host.toLowerCase() !== 'github.com') return undefined;
  const parts = path
    .replace(/^\/+/, '')
    .replace(/\.git$/, '')
    .split('/');
  return parts.length === 2 && parts.every(Boolean) ? `${parts[0]}/${parts[1]}` : undefined;
}
