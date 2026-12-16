/** Upstream repository, used when the remote cannot be trusted. */
export const UPSTREAM_SLUG: string;

/** Resolve owner/repo from a remote URL; falls back to the upstream slug. */
export function resolveSlugFrom(
  url: string,
  slugFn?: (host: string, path: string) => string | undefined
): string;

/** Extract owner/repo from a github.com host and path; undefined otherwise. */
export function slugOf(host: string, path: string): string | undefined;
