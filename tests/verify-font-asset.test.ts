import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * @test ISSUE-236
 * @intent 字体是 LFS 对象，源码 tarball / 无 git-lfs 的机器拿到的是 133 字节指针。
 *   原来的错误提示只给 `git lfs pull`——对"从不 clone、只用发布包升级"的运维者是一条
 *   走不通的路，而且 v1.19.3 的 release 没有任何附件（#236 实测）。这里钉住：提示必须
 *   同时给出**非 git** 的可执行下载命令，且该 URL 指向的是 LFS media 端点而不是 raw
 *   （raw 对同一路径返回的仍是指针）。
 */

const SCRIPT = 'scripts/verify-font-asset.mjs';
// The oid below is the checksum of the PUBLIC font object, copied from the
// pointer that a non-LFS checkout receives. It is the fixture this test needs —
// not a credential — so it is explicitly allowlisted for detect-secrets rather
// than hidden, which keeps the fixture readable and the gate honest.
const POINTER = [
  'version https://git-lfs.github.com/spec/v1',
  'oid sha256:51792f609c7fd918ef5013ec46c64f8e7dc955015c5d492fd73945ba936188b3', // pragma: allowlist secret
  'size 16437340',
  '',
].join('\n');

const dir = mkdtempSync(join(tmpdir(), 'font-hint-'));
const pointerPath = join(dir, 'pointer.otf');
writeFileSync(pointerPath, POINTER);

afterAll(() => {
  // The temp dir is tiny; leaving it would still be a leak on every run.
  try {
    execFileSync('rm', ['-rf', dir]);
  } catch {
    /* best effort */
  }
});

/** Run the verifier and return { status, output } without throwing. */
function runVerify(target: string): { status: number; output: string } {
  try {
    const out = execFileSync(process.execPath, [SCRIPT, target], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, output: out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { status: err.status ?? 1, output: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

describe('verify-font-asset failure advice (issue #236)', () => {
  it('rejects an LFS pointer', () => {
    const { status } = runVerify(pointerPath);
    expect(status).toBe(1);
  });

  it('offers a NON-git download route, not only `git lfs pull`', () => {
    // This is the #236 assertion. An operator upgrading from a codeload tarball
    // has no repository and no git-lfs, so advice that names only `git lfs pull`
    // is advice they cannot follow.
    const { output } = runVerify(pointerPath);
    expect(output).toContain('git lfs pull');
    expect(output).toContain('curl');
    expect(output).toMatch(/NO git/i);
  });

  it('points at the LFS media endpoint, never at raw.githubusercontent', () => {
    const { output } = runVerify(pointerPath);
    expect(output).toContain('media.githubusercontent.com/media/');
    // A raw URL returns the 133-byte pointer for the same path — following it
    // reproduces the exact bug, which is why this is asserted rather than assumed.
    expect(output).not.toContain('raw.githubusercontent.com');
  });

  it('names the verification step so the operator can confirm the fix', () => {
    const { output } = runVerify(pointerPath);
    expect(output).toContain('verify-font-asset.mjs');
  });

  it('keeps the pointer-detection magic in sync with .gitattributes coverage', () => {
    // `.gitattributes` marks assets/fonts/*.otf as LFS. If the font ever stops
    // being an LFS object this whole test describes a situation that can no
    // longer happen — so the assumption is asserted, not implied.
    const attrs = readFileSync('.gitattributes', 'utf8');
    expect(attrs).toMatch(/assets\/fonts\/\*\.otf\s+filter=lfs/);
  });
});
