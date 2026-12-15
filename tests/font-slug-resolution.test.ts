import { describe, expect, it } from 'vitest';
import { resolveSlugFrom, slugOf } from '../scripts/lib/font-slug.mjs';

/**
 * @test REQ-FONT-HINT-SLUG
 * @intent 字体提示里的下载 URL 由 git remote 解析出 `owner/repo`。这段逻辑被改了
 *   九轮（错分支 404、硬编码 owner 让 fork 404、正则漏端口、不校验 host），最后一轮
 *   的问题是：注释声称「slug 区域的 bug 会传播」，但那只是人工注入验证过一次的散文
 *   承诺——**没有任何自动化证据**。
 *
 *   这里把那个承诺变成测试。关键的一条是 `a bug in the slug function PROPAGATES`：
 *   它注入一个会抛错的 slugFn，要求错误逃出来而不是被降级成上游默认值。那样一个
 *   静默降级会让**每个** URL 都指向上游，而表面上像"这个 remote 有点怪"。
 */

const UPSTREAM = 'boyingliu01/dialog-survey';

describe('slugOf', () => {
  it('extracts owner/repo from a github.com host', () => {
    expect(slugOf('github.com', '/foo/bar')).toBe('foo/bar');
    expect(slugOf('github.com', '/foo/bar.git')).toBe('foo/bar');
  });

  it('is case-insensitive about the host but exact about which host', () => {
    expect(slugOf('GitHub.com', '/foo/bar')).toBe('foo/bar');
    // Not endsWith/includes: evil-github.com and notgithub.com must not pass.
    expect(slugOf('evil-github.com', '/foo/bar')).toBeUndefined();
    expect(slugOf('notgithub.com', '/foo/bar')).toBeUndefined();
  });

  it('rejects paths that are not exactly owner/repo', () => {
    expect(slugOf('github.com', '/foo')).toBeUndefined();
    expect(slugOf('github.com', '/foo/bar/baz')).toBeUndefined();
  });
});

describe('resolveSlugFrom', () => {
  it('handles the four remote shapes a developer actually has', () => {
    expect(resolveSlugFrom('git@github.com:foo/bar.git')).toBe('foo/bar');
    // The case a single regex got wrong: `:22` read as the owner separator.
    expect(resolveSlugFrom('ssh://git@github.com:22/foo/bar.git')).toBe('foo/bar');
    expect(resolveSlugFrom('https://github.com/foo/bar.git')).toBe('foo/bar');
    expect(resolveSlugFrom('git@gitee.com:mirrors/x.git')).toBe(UPSTREAM);
  });

  it('falls back for an unparseable remote instead of throwing', () => {
    expect(resolveSlugFrom('not a url at all')).toBe(UPSTREAM);
    expect(resolveSlugFrom('')).toBe(UPSTREAM);
  });

  it('a bug in the slug function PROPAGATES rather than degrading', () => {
    // The invariant the code comment claims. `instanceof TypeError` narrowing was
    // the first attempt and it did NOT provide this: slug bugs throw TypeError
    // too, so they were swallowed and every URL silently became the upstream one.
    // The fix was scope — only `new URL` is guarded — and this is what pins it.
    const buggy = () => {
      throw new TypeError('Cannot read properties of null (reading "1")');
    };

    expect(() => resolveSlugFrom('https://github.com/foo/bar.git', buggy)).toThrow(TypeError);
    expect(() => resolveSlugFrom('git@github.com:foo/bar.git', buggy)).toThrow(TypeError);
  });
});
