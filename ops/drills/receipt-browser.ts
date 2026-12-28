import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright-core';
import { expect } from 'vitest';
import { signSession, type GitHubSession } from '../../lib/auth';

export async function receiptBrowser(
  owner: GitHubSession,
  reviewer: GitHubSession,
  run: string,
  verifyFinal: () => Promise<void>,
) {
  const url = new URL(process.env.DATABASE_URL!);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/tokpop_test_[a-f0-9]{32}$/.test(url.pathname)
  )
    throw Error('Disposable database required');
  const chrome =
    process.env.CHROMIUM_BIN ??
    [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/usr/bin/chromium',
      '/usr/bin/google-chrome',
    ].find(existsSync);
  if (!chrome) throw Error('Provide CHROMIUM_BIN pointing to an existing Chromium installation.');
  process.env.SESSION_SECRET = randomBytes(32).toString('hex');
  const journal = mkdtempSync(join(realpathSync(tmpdir()), 'tokpop-browser-withdrawals-'));
  const child = fork(fileURLToPath(new URL('./receipt-test-server.mjs', import.meta.url)), [], {
    execArgv: [],
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
      DO_NOT_TRACK: '1',
      TOKPOP_BROWSER_DRILL: '1',
      DATABASE_URL: url.href,
      DATABASE_SSL: 'disable',
      SESSION_SECRET: process.env.SESSION_SECRET,
      TOKPOP_RUN_RECEIPTS: '1',
      TOKPOP_RUN_SHARE: '1',
      TOKPOP_RUN_PROOF: '1',
      TOKPOP_BILLING_TEST: '1',
      TOKPOP_BILLING_CHECKOUT: '0',
      TOKPOP_PRIVACY_OPS: '1',
      TOKPOP_ERASURE_DIRECTORY: journal,
      TOKPOP_ERASURE_JOURNAL_KEY: randomBytes(32).toString('hex'),
    },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const deadline = AbortSignal.timeout(45000);
  const exited = once(child, 'exit');
  const stop = () => {
    if (child.exitCode === null) child.kill('SIGKILL');
    void browser?.close().catch(() => {});
  };
  deadline.addEventListener('abort', stop, { once: true });
  try {
    const [{ port }] = await Promise.race([
      once(child, 'message'),
      once(child, 'exit').then(() => {
        throw Error('Local test server exited');
      }),
    ]);
    const origin = 'http://127.0.0.1:' + port;
    console.log('Receipt browser fixture is listening.');
    browser = await chromium.launch({
      executablePath: chrome,
      headless: true,
      chromiumSandbox: true,
      args: ['--disable-background-networking', '--no-first-run'],
    });
    const ctx = await browser.newContext({ viewport: { width: 375, height: 812 }, serviceWorkers: 'block' });
    await ctx.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    const cookie = async (u: GitHubSession) =>
      ctx.addCookies([
        { name: 'anp_session', value: await signSession(u), url: origin, httpOnly: true, sameSite: 'Strict' },
      ]);
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    page.setDefaultNavigationTimeout(8000);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await cookie(reviewer);
    await page.goto(origin + '/dashboard');
    await page.getByRole('link', { name: 'Track an integration' }).click();
    await page.getByRole('heading', { name: 'Track an integration' }).waitFor();
    await page.getByRole('link', { name: 'Continue without tracking' }).waitFor();
    await page.goto(origin + '/org/77/costs');
    await page.getByText('No shared runs are available to this account.').waitFor();
    await page.getByText('Fixed workspace comparisons require a Team plan.').waitFor();
    console.log('Empty and plan-limit views passed.');
    await page.goto(origin + '/org/77/billing');
    await page.getByText(/Billing contact/).waitFor();
    expect(await page.getByRole('heading', { name: 'Invoices' }).count()).toBe(0);
    const privacy = (data: Record<string, unknown>) =>
      ctx.request.post(origin + '/api/v2/privacy/77', { data, headers: { origin } });
    const requested = await privacy({ op: 'export' });
    expect(requested.status()).toBe(200);
    const exportGrant = await requested.json();
    expect(exportGrant.categories).toEqual(['runs']);
    const deniedExport = await privacy({ op: 'download', token: exportGrant.token, category: 'invoices' });
    expect(deniedExport.status()).toBe(403);
    await cookie(owner);
    await page.goto(origin + '/org/77/billing');
    await page.getByRole('heading', { name: 'Invoices' }).waitFor();
    await page.getByText('No invoices yet.').waitFor();
    expect(await page.getByRole('button', { name: 'Open test checkout' }).count()).toBe(0);
    console.log('Role-scoped billing and exports passed with checkout disabled.');
    await page.goto(origin + '/org/77/integrations/' + run);
    await page.getByText(/partial coverage/).waitFor();
    await page.getByText('Repository cost access is required.').waitFor();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.keyboard.press('Tab');
    expect(await page.locator(':focus').count()).toBe(1);
    const refresh = page.getByRole('button', { name: 'Refresh receipt' });
    console.log('Partial receipt and phone layout passed.');
    await verifyFinal();
    await refresh.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('heading', { name: 'verified', exact: true }).waitFor();
    console.log('Verified status and keyboard refresh passed.');
    const [dl] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('link', { name: 'Download CSV' }).click(),
    ]);
    expect(dl.suggestedFilename()).toBe('integration-receipt.csv');
    await page.getByText('Correct or remove this receipt').click();
    console.log('CSV download passed.');
    const [revoked] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/revoke') && r.request().method() === 'POST'),
      page.getByRole('button', { name: 'Revoke workspace sharing' }).click(),
    ]);
    expect(revoked.status()).toBe(200);
    expect(readdirSync(journal).filter((name) => name.endsWith('.json'))).toHaveLength(1);
    console.log('Revocation acknowledged and recorded in the fixture journal.');
    await page.getByText(/This view is unavailable/).waitFor();
    expect(await page.getByText(/partial coverage/).count()).toBe(0);
    await page.goto(origin + '/integrations/track');
    await page.getByRole('link', { name: 'Continue without tracking' }).waitFor();
    await ctx.clearCookies();
    const denied = await page.goto(origin + '/org/77/integrations/' + run);
    expect(denied?.status()).toBe(404);
    expect(errors).toEqual([]);
    console.log('Revoked and signed-out views passed.');
  } finally {
    deadline.removeEventListener('abort', stop);
    if (child.connected) child.disconnect();
    if (child.exitCode === null) child.kill();
    await Promise.race([exited, wait(2000)]);
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await browser?.close();
    rmSync(journal, { recursive: true, force: true });
  }
}
