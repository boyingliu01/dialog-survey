#!/usr/bin/env node
/**
 * Fail the build when the CJK font is a Git LFS pointer instead of a font.
 *
 * `assets/fonts/*.otf` is a Git LFS object (`.gitattributes`). Any clone that
 * did not run `git lfs pull` — CI without `lfs: true`, a `git archive`, a
 * shallow automation checkout, an operator following the README — receives a
 * 133-byte text file:
 *
 *   version https://git-lfs.github.com/spec/v1
 *   oid sha256:51792f6...
 *   size 16437340
 *
 * That file EXISTS, at the RIGHT PATH, with the RIGHT EXTENSION, so every
 * "is the font there?" check passes: the image builds, the service starts, and
 * every exported PDF renders Chinese as blank boxes (issue #217). The failure
 * the product ships is the one nobody sees — a respondent gets a PDF with no
 * readable text.
 *
 * So this validates the bytes, not the path:
 *   - rejects an LFS pointer by content, with the command that fixes it;
 *   - requires an OpenType (`OTTO`) or TrueType (`0x00010000`) magic number, so
 *     any other placeholder fails too;
 *   - rejects an implausibly small file, catching truncation.
 *
 * Usage: node scripts/verify-font-asset.mjs [path]
 * Exit:  0 = a real font, 1 = pointer / not a font / unreadable / too small.
 */
import { execFileSync } from 'node:child_process';
import { open, stat } from 'node:fs/promises';

/** The bundled CJK font is ~16 MB; anything under 1 MB is truncated or a stub. */
const MIN_FONT_BYTES = 1024 * 1024;

const LFS_POINTER_MAGIC = 'version https://git-lfs.github.com/spec/v1';

/** OpenType (`OTTO`), TrueType (`0x00010000`), Apple TrueType (`true`), TTC (`ttcf`). */
const FONT_MAGICS = [
  Buffer.from([0x4f, 0x54, 0x54, 0x4f]),
  Buffer.from([0x00, 0x01, 0x00, 0x00]),
  Buffer.from('true', 'ascii'),
  Buffer.from('ttcf', 'ascii'),
];

const target = process.argv[2] ?? 'assets/fonts/NotoSansCJKsc-Regular.otf';

/**
 * How to obtain the REAL font, for both kinds of checkout (issue #236).
 *
 * The original advice was `git lfs pull` alone, which is correct only when the
 * directory is a git clone WITH git-lfs installed. #236 was filed by an operator
 * who upgrades from the GitHub source tarball (`codeload`), never clones, and has
 * no git-lfs: for them the only printed remedy was impossible, the v1.19.3 release
 * carries no font asset, and the build could not proceed. Both routes are printed,
 * and the HTTP one is spelled out in full rather than described, because the
 * operator hitting this is in the middle of a deploy.
 *
 * `media.githubusercontent.com/media/<owner>/<repo>/<ref>/<path>` is the LFS media
 * endpoint: it serves the OBJECT BYTES, whereas `raw.githubusercontent.com` serves
 * the 133-byte pointer for the same path. Measured for v1.19.3: HTTP 200,
 * 16,437,340 bytes, sha256 51792f609c7fd918ef5013ec46c64f8e7dc955015c5d492fd73945ba936188b3 —
 * which is exactly the `oid` recorded in the pointer, so the download is verifiable.
 */
/**
 * `owner/repo` for the media URL, from the checkout's own remote when possible.
 *
 * AR-02 / FC-01: hardcoding the upstream owner meant a FORK got a 404 from the
 * wrong repository — while the same message told them media.githubusercontent.com
 * needs a token for private forks, i.e. it treated forks as a supported case.
 *
 * Three things the first attempt got wrong, all of them the same class of error —
 * "produce a plausible URL" instead of "produce a correct one":
 *
 *   1. A single regex mis-parsed SSH URLs with a port
 *      (`ssh://git@github.com:22/owner/repo.git` — the `:22` was read as the
 *      separator and the slug came out malformed).
 *   2. It never validated the HOST, so a `gitlab.com` or `gitee.com` origin
 *      produced a `media.githubusercontent.com` URL that 404s.
 *   3. The catch-comment claimed non-GitHub remotes fell back to upstream. The
 *      code did no such thing.
 *
 * The rule now: parse properly, trust the slug ONLY from a github.com remote, and
 * fall back to upstream otherwise. A wrong owner is worse than the default one,
 * because the default at least points at a repository that exists.
 */
/**
 * Upstream repository, used when the remote cannot be trusted (no git, malformed
 * URL, or a non-GitHub host).
 *
 * A named constant rather than three copies of the same literal scattered through
 * the function: the value is one fact, and it appears in the printed hint as well
 * as in the fallback, so the two must not drift.
 */
const UPSTREAM_SLUG = 'boyingliu01/dialog-survey';

function repoSlugOf() {
  const GITHUB = 'github.com';
  let url;
  try {
    url = execFileSync('git', ['remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    }).trim();
  } catch {
    // No git, no remote: the tarball case this hint exists for.
    return UPSTREAM_SLUG;
  }

  const slug = (host, path) => {
    if (host.toLowerCase() !== GITHUB) return undefined;
    const parts = path
      .replace(/^\/+/, '')
      .replace(/\.git$/, '')
      .split('/');
    return parts.length === 2 && parts.every(Boolean) ? `${parts[0]}/${parts[1]}` : undefined;
  };

  // scp-like: git@github.com:owner/repo.git  (a colon, but no scheme)
  const scp = /^[^@/]+@([^:/]+):(.+)$/.exec(url);
  if (scp) return slug(scp[1], scp[2]) ?? UPSTREAM_SLUG;

  // Everything else: let the URL parser handle scheme, port and credentials.
  //
  // The try/catch covers ONLY the construction. `instanceof TypeError` was the
  // first attempt at narrowing, and it was wrong: `slug()` throws TypeError for
  // its own bugs too (a null regex match read as `m[1]`, a property of undefined,
  // calling a non-function), so those would still be degraded to `UPSTREAM_SLUG`
  // — silently, forever, looking like "the remote is odd". The fix is SCOPE, not
  // exception class: parse inside the guard, and let everything after it fail
  // loudly.
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    // An unparseable remote is not something the operator can act on; the hint
    // still works, pointing at upstream.
    return UPSTREAM_SLUG;
  }
  return slug(parsed.hostname, parsed.pathname) ?? UPSTREAM_SLUG;
}

function fontFetchHints(ref = process.env.FONT_REF ?? 'master') {
  const slug = process.env.FONT_REPO ?? repoSlugOf();
  const url = `https://media.githubusercontent.com/media/${slug}/${ref}/assets/fonts/NotoSansCJKsc-Regular.otf`;
  // An ARRAY of lines joined at the end: Biome forbids string concatenation
  // (useTemplate), and one template literal holding ten lines would be the only
  // wall of text in this file.
  return [
    'Get the real font, either way:',
    '  (a) git checkout with git-lfs:  git lfs install && git lfs pull',
    '  (b) NO git (source tarball / codeload; needs network access):',
    `      curl -fL -o ${target} \\`,
    `        ${url}`,
    // The ref is a real value, not a placeholder: this default is a tag that
    // exists. `FONT_REF` overrides it when the reader is on a different release,
    // and the hint says so — an operator mid-deploy needs a line they can paste,
    // not one they must assemble from three variables.
    '      (the owner comes from your git remote; the ref defaults to `master`).',
    '      Re-run with FONT_REPO=<owner/repo> or FONT_REF=<tag or branch> to change',
    '      either one — the values above are already resolved, not placeholders.',
    '      then confirm: node scripts/verify-font-asset.mjs',
    // VERIFIED end-to-end 2026-12-15 against the real endpoint:
    //   GET media.githubusercontent.com/media/<repo>/master/.../NotoSansCJKsc-Regular.otf
    //   -> HTTP 206, first 16 bytes `OTTO \0 020 001 \0 \0 004 \0 \0 B A S E`
    //      (the OpenType magic), i.e. the LFS object bytes, not the 133-byte pointer.
    // `main` returned 404 — this repository's default branch is `master`, and the
    // hint said `main` before that was checked. The ref is a real value, not a
    // placeholder, because the reader this targets is mid-deploy with no git to
    // look one up.
    '      private forks: add -H "Authorization: Bearer $GITHUB_TOKEN".',
    '      offline / air-gapped: this route needs network access. Copy the font in',
    '      from another machine, then re-run this script to confirm the bytes.',
    '  (c) CI: set `lfs: true` on actions/checkout.',
    'Skipping this does NOT fail loudly downstream — the image builds and runs, and',
    'every exported PDF silently renders Chinese as blank boxes (issue #217).',
  ].join('\n');
}

function fail(reason, hint) {
  process.stderr.write(`\n[verify-font-asset] FAILED: ${reason}\n`);
  if (hint) process.stderr.write(`${hint}\n`);
  process.stderr.write('\n');
  process.exit(1);
}

const info = await stat(target).catch(() => null);
if (!info || !info.isFile()) {
  fail(
    `${target} is missing`,
    'The CJK font did not make it into the build context. Check .dockerignore\n' +
      '(`assets/` must not be excluded) and that the checkout contains the file.'
  );
}

if (info.size > 0 && info.size < MIN_FONT_BYTES) {
  // Read the head before judging: an LFS pointer is ~130 bytes but a truncated
  // real font would also be small, and the two need different advice.
  const probe = Buffer.alloc(Math.min(200, info.size));
  const handle = await open(target, 'r');
  try {
    await handle.read(probe, 0, probe.length, 0);
  } finally {
    await handle.close();
  }
  const text = probe.toString('utf8');

  if (text.startsWith(LFS_POINTER_MAGIC)) {
    fail(
      `${target} is a Git LFS pointer (${info.size} bytes), not a font`,
      `${fontFetchHints(process.env['FONT_REF'] ?? 'master')}\nThen rebuild the image.`
    );
  }

  fail(
    `${target} is only ${info.size} bytes — too small to be a CJK font`,
    `The file is truncated or a placeholder.\n${fontFetchHints(process.env['FONT_REF'] ?? 'master')}`
  );
}

const head = Buffer.alloc(4);
const handle = await open(target, 'r');
try {
  await handle.read(head, 0, 4, 0);
} finally {
  await handle.close();
}

const isFont = FONT_MAGICS.some((magic) => head.equals(magic));
if (!isFont) {
  fail(
    `${target} does not start with an OpenType/TrueType magic number (got ${head.toString('hex')})`,
    `The file is not a font.\n${fontFetchHints(process.env['FONT_REF'] ?? 'master')}\nThen rebuild.`
  );
}

process.stdout.write(
  `[verify-font-asset] OK: ${target} (${(info.size / 1024 / 1024).toFixed(1)} MB, magic ${head.toString('hex')})\n`
);
