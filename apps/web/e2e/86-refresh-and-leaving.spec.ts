import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { ANONYMOUS_STATE } from './test-utils/auth-state';

/**
 * A page that refreshes itself while the browser is leaving it, answered with a page to load instead (after a release,
 * for example): the old page is not loaded in place of the next one. patches/next@16.4.6.patch, which admin-web tests
 * in full: apps/admin-web/e2e/53-refresh-and-leaving.spec.ts.
 */
test.use({ storageState: ANONYMOUS_STATE });

const PAGE = '/en/explore';
const NEXT = '/en/community-guidelines';

type AppWindow = typeof window & { next?: { router?: { refresh(): void } }; sameDocument?: boolean };
/** What the pages call themselves, after a switch of channel or account for example */
const refresh = (page: Page) => page.evaluate(() => { (window as AppWindow).next!.router!.refresh(); });
const isSameDocument = (page: Page) => page.evaluate(() => (window as AppWindow).sameDocument === true);

/** Opens the page; every refresh of it is answered with another page. Returns how many were made */
async function openPage(page: Page) {
  await page.goto(PAGE);
  await page.waitForFunction(() => !!(window as AppWindow).next?.router);
  await page.evaluate(() => { (window as AppWindow).sameDocument = true; });
  let refreshes = 0;
  await page.route((url) => url.pathname === PAGE && url.searchParams.has('_rsc'), (route) => {
    if (route.request().headers()['next-router-prefetch'] !== undefined) return route.continue();
    refreshes += 1;
    return route.fulfill({ contentType: 'text/html', body: '<h1>Another page</h1>' });
  });
  return () => refreshes;
}

test('LEAVE-WEB-01 the old page is not loaded while the browser is leaving it', async ({ page }) => {
  const refreshes = await openPage(page);
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await page.route((url) => url.pathname === NEXT, async (route) => {
    await held;
    await route.continue().catch(() => {});
  });
  const oldPageLoads: string[] = [];
  page.on('request', (r) => {
    if (r.isNavigationRequest() && r.frame() === page.mainFrame() && new URL(r.url()).pathname === PAGE) oldPageLoads.push(r.url());
  });
  // Set off by the browser leaving: Playwright waits with every action from then on
  await page.evaluate(() => {
    // eslint-disable-next-line no-restricted-syntax -- the browser's own event
    window.addEventListener('beforeunload', () => { setTimeout(() => (window as AppWindow).next!.router!.refresh(), 200); }, { once: true });
  });
  const left = page.goto(NEXT).then(() => 'left', (error: Error) => error.message.split('\n')[0]);
  await expect.poll(refreshes, { message: 'refreshed again while the browser is leaving' }).toBeGreaterThan(1);
  await page.waitForTimeout(500);
  expect(oldPageLoads).toEqual([]);
  answer();
  expect(await left).toBe('left');
  await expect(page).toHaveURL(new RegExp(`${NEXT}$`));
});

test('LEAVE-WEB-02 a page that stays after all is loaded once leaving is over', async ({ page }) => {
  await page.clock.install();
  const refreshes = await openPage(page);
  // What a link to a download, Stop or "stay on this page" comes to
  // eslint-disable-next-line no-restricted-syntax -- the browser's own event
  await page.evaluate(() => { window.dispatchEvent(new Event('beforeunload')); });
  await refresh(page);
  await expect.poll(refreshes).toBeGreaterThan(1);
  expect(await isSameDocument(page), 'the page waits').toBe(true);
  await page.clock.fastForward(31_000);
  await expect.poll(() => isSameDocument(page).catch(() => true), { message: 'the page is loaded', timeout: 20_000 }).toBe(false);
  await expect(page).toHaveURL(new RegExp(`${PAGE}$`));
});
