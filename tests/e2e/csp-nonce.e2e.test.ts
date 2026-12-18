// @mutation-threshold: 0
import { type Browser, type BrowserContext, type Page, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hasPlaywrightBrowser } from '../helpers/browser-available.js';
import { loginAdmin, stubE2EAdminCredentials } from './helpers/admin-login.js';
import { closeE2EResources, createE2EServer } from './helpers/e2e-server.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * Browser-level proof that the per-request CSP nonce works end to end (#243).
 *
 * This is the assertion ADR-0002 requires for re-introducing the nonce: the
 * previous attempt passed `app.inject()` header-vs-body equality while the real
 * page had `nonce=""` on every script and `typeof window.reanalyzeInterview ===
 * 'undefined'` (CSP blocked the inline scripts). Only a real browser can catch
 * that, because it is the browser that evaluates the CSP and runs the scripts.
 */
describe.skipIf(!hasPlaywrightBrowser())('CSP nonce in a real browser (#243)', () => {
  let server: Awaited<ReturnType<typeof createE2EServer>>;
  let cleanupServer: Awaited<ReturnType<typeof createE2EServer>> | undefined;
  let browser: Browser;
  let cleanupBrowser: Browser | undefined;
  let context: BrowserContext;
  let cleanupContext: BrowserContext | undefined;
  let page: Page;
  let baseUrl: string;
  const interviewIds: string[] = [];
  const planIds: string[] = [];
  const templateIds: string[] = [];

  beforeAll(async () => {
    stubE2EAdminCredentials();
    server = await createE2EServer(0);
    cleanupServer = server;
    baseUrl = server.baseUrl;

    browser = await chromium.launch({ headless: true });
    cleanupBrowser = browser;
    context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: 'zh-CN',
      extraHTTPHeaders: { 'Cache-Control': 'no-cache' },
    });
    cleanupContext = context;
    page = await context.newPage();
    await loginAdmin(page, baseUrl);

    const template = await server.prisma.template.create({
      data: {
        name: 'E2E CSP Nonce Template',
        description: 'Template for the CSP nonce browser test',
        content: JSON.stringify({
          questions: ['您对这个项目有什么看法？'],
          invitationPrompt: '欢迎参与本次访谈',
        }),
        status: 'PUBLISHED',
      },
    });
    templateIds.push(template.id);

    const plan = await server.prisma.interviewPlan.create({
      data: { name: 'E2E CSP Nonce Plan', templateId: template.id, status: 'RUNNING' },
    });
    planIds.push(plan.id);

    const interview = await server.prisma.interview.create({
      data: {
        userId: 'csp-nonce-user-001',
        templateId: template.id,
        planId: plan.id,
        status: 'COMPLETED',
      },
    });
    interviewIds.push(interview.id);
  });

  afterAll(async () => {
    const prisma = server?.prisma;
    if (prisma) {
      for (const id of interviewIds) {
        await prisma.analysisFailure.deleteMany({ where: { interviewId: id } }).catch(() => {});
        await prisma.message.deleteMany({ where: { interviewId: id } }).catch(() => {});
        await prisma.interview.delete({ where: { id } }).catch(() => {});
      }
      for (const id of planIds) {
        await prisma.interviewPlan.delete({ where: { id } }).catch(() => {});
      }
      for (const id of templateIds) {
        await prisma.template.delete({ where: { id } }).catch(() => {});
      }
    }
    try {
      await closeE2EResources(cleanupServer, cleanupBrowser, cleanupContext);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('gives every inline script on the report page a non-empty matching nonce and runs it', async () => {
    const interviewId = interviewIds[0];
    const response = await page.goto(`${baseUrl}/admin/content/reports/${interviewId}`, {
      waitUntil: 'load',
    });
    expect(response?.status()).toBeLessThan(500);

    const csp = response?.headers()['content-security-policy'] ?? '';
    const headerNonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    expect(headerNonce).toBeTruthy();

    // Read the RAW response HTML, not the DOM: Chromium hides the nonce content
    // attribute from DOM APIs (getAttribute('nonce') returns '' by design).
    const rawHtml = (await response?.body())?.toString('utf-8') ?? '';
    const pageNonces = Array.from(rawHtml.matchAll(/<script[^>]*\bnonce="([^"]*)"/g), (m) => m[1]);
    expect(pageNonces.length).toBeGreaterThan(0);
    for (const nonce of pageNonces) {
      expect(nonce).toBe(headerNonce);
    }

    // The browser must actually EXECUTE the nonce-bearing inline script: the
    // function it defines is the one the 重新分析 button calls. Before the fix
    // this was `undefined` because CSP blocked the script.
    const fnType = (await page.evaluate('typeof window.reanalyzeInterview')) as string;
    expect(fnType).toBe('function');
  });

  it('keeps inline scripts executable after an HTMX fragment swap', async () => {
    // Fragment scripts arrive via innerHTML; the browser hides their nonce
    // attribute, so HTMX must re-stamp them from htmx.config.inlineScriptNonce
    // (set by the shell). Without it the reanalyze button is silently dead.
    await page.goto(`${baseUrl}/admin`, { waitUntil: 'load' });
    const interviewId = interviewIds[0];
    await page.evaluate(
      (id) =>
        new Promise<void>((resolve, reject) => {
          const host = globalThis as unknown as {
            htmx: { ajax: (method: string, url: string, cfg: object) => Promise<unknown> };
          };
          host.htmx
            .ajax('GET', `/admin/content/reports/${id}`, {
              target: '#main-content',
              swap: 'innerHTML',
            })
            .then(
              () => resolve(),
              (err: unknown) => reject(err)
            );
        }),
      interviewId
    );
    const fnType = (await page.evaluate('typeof window.reanalyzeInterview')) as string;
    expect(fnType).toBe('function');
    const configNonce = (await page.evaluate('window.htmx.config.inlineScriptNonce')) as string;
    expect(configNonce).toBeTruthy();
  });

  it('reuses no nonce across requests', async () => {
    const first = await page.goto(`${baseUrl}/admin/content/reports/${interviewIds[0]}`, {
      waitUntil: 'load',
    });
    const second = await page.goto(`${baseUrl}/admin/content/reports/${interviewIds[0]}`, {
      waitUntil: 'load',
    });
    const firstNonce = /'nonce-([^']+)'/.exec(
      first?.headers()['content-security-policy'] ?? ''
    )?.[1];
    const secondNonce = /'nonce-([^']+)'/.exec(
      second?.headers()['content-security-policy'] ?? ''
    )?.[1];
    expect(firstNonce).toBeTruthy();
    expect(secondNonce).toBeTruthy();
    expect(firstNonce).not.toBe(secondNonce);
  });
});
