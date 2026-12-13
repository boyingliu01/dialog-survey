import { describe, expect, it } from 'vitest';
import {
  NO_BROWSER_REASON,
  hasPlaywrightBrowser,
  probeBrowserCache,
} from './helpers/browser-available.js';

/**
 * @test REQ-TEST-BROWSER-GUARD
 * @intent 浏览器依赖的用例必须**跳过**而不是**失败**。2026-12-07 之前，所有 Playwright
 *   用例在 `chromium.launch()` 失败时 throw，而在没装浏览器的机器上 Gate 5 会回退到
 *   全量 suite —— 于是任何不相关的提交都被 9 个红测试挡住。一个开发者无法在本地修复
 *   （要下载 177 MB）的红门禁，只会教人学会绕过它。
 * @covers 探测函数对「有/无浏览器」的判定方向、以及探测自身失败时不会静默禁用整套测试
 */

describe('browser availability guard', () => {
  it('answers with a boolean, never throws', () => {
    // The probe shells out to `npx playwright install --dry-run`; whatever it
    // finds, the answer must be usable at module-collection time (`describe.skipIf`
    // evaluates during collection, so a throw here would abort the whole file).
    expect(typeof hasPlaywrightBrowser()).toBe('boolean');
  });

  it('is stable across calls, so a suite cannot skip on one read and run on another', () => {
    expect(hasPlaywrightBrowser()).toBe(hasPlaywrightBrowser());
  });

  it('refuses to SKIP in CI — a suite that did not run must not report green', () => {
    // Code-walkthrough FC-04/AR-03. Skipping is a local convenience. On a CI
    // runner a missing browser is an environment defect, and turning it into a
    // skip produces exactly the failure mode this repository keeps documenting:
    // a check that did not run, reported as a check that passed.
    expect(String(hasPlaywrightBrowser)).toMatch(/isCi\(\)/);
    expect(String(hasPlaywrightBrowser)).toMatch(/Refusing to skip in CI/);
  });

  it('fails LOUD rather than skipping when the probe itself is unusable', () => {
    // The contract that matters: uncertainty means RUN. If `npx` is missing or
    // times out, returning false would silently disable every browser suite on a
    // machine where the browsers are perfectly fine — a green build that verified
    // nothing, which is the failure mode this repository keeps documenting.
    //
    // Asserted through the source rather than by faking npx: the catch arm is the
    // contract, and reading it keeps this test independent of the shell.
    // The catch arm now lives in `probeBrowserCache`, which `hasPlaywrightBrowser`
    // wraps with the CI rule; both are part of the same contract.
    const source = readProbeSource();
    expect(source).toMatch(/catch\s*\{[\s\S]*?return true;/);
  });

  it('documents the command that turns a skip into a real run', () => {
    expect(NO_BROWSER_REASON).toContain('npx playwright install chromium');
  });
});

/** Read the guard module's own source for the catch-arm assertion. */
function readProbeSource(): string {
  // Reading BOTH functions' source text is intentional: the catch arm cannot be
  // exercised without breaking `npx`, and a test that spawns a broken npx would
  // be testing the environment rather than the contract. The probe was split
  // into `probeBrowserCache` when the CI rule was added, so the source has to be
  // read from there too.
  return `${String(hasPlaywrightBrowser)}\n${String(probeBrowserCache)}`;
}
