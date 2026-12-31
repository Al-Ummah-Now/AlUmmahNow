/**
 * A page that refreshes itself (a live update, a changed preference) while the browser is leaving it, or while the
 * network is away. Nobody asked for either to load the page: leaving goes on, and what was typed stays.
 * patches/next@16.4.6.patch
 */
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { headerControl, openMainNav, waitForHydration } from './support/ui';
import { LOCAL_STACK, storageStatePath } from './support/env';
import { stackSql } from './support/local-stack';

const REPORTS = 'al-ummah-now-reports';

test.use({ storageState: storageStatePath('superadmin') });

/** A press that starts a refresh, as a live update does. Not click(): that waits for the navigation on its way */
async function startRefresh(page: Page) {
  const toggle = await headerControl(page, 'theme-toggle');
  await toggle.evaluate((el: HTMLElement) => el.click());
}

test('LEAVE-01 a refresh that starts while the browser is leaving does not bring the old page back', async ({ page }) => {
  await page.goto('/moderation');
  await waitForHydration(await headerControl(page, 'theme-toggle'));
  // The next page takes a moment
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await page.route('**/dashboard', async (route) => {
    await held;
    await route.continue().catch(() => {}); // the old page had cancelled it
  });
  // Set off from inside the page, a second ahead: Playwright waits with every action while the browser is leaving
  let refreshed = false;
  const started = page.waitForEvent('console', (message) => message.text() === 'refresh started').then(() => { refreshed = true; });
  await page.evaluate(() => {
    const toggle = document.querySelector<HTMLElement>('[data-testid="theme-toggle"]')!;
    setTimeout(() => { toggle.click(); console.log('refresh started'); }, 1000);
  });
  const asked = page.waitForRequest((r) => r.isNavigationRequest() && new URL(r.url()).pathname === '/dashboard');
  const left = page.goto('/dashboard').then(() => 'left', (error: Error) => error.message.split('\n')[0]);
  await asked;
  expect(refreshed, 'the browser is leaving first').toBe(false);
  await started;
  // Long enough for the refused request and for what followed it
  await page.waitForTimeout(500);
  answer();
  expect(await left).toBe('left');
  await expect(page).toHaveURL(/\/dashboard$/);
});

/** What the router asks for at this address, without what it fetches ahead */
const routerAsks = (path: string) => (url: URL) => `${url.pathname}${url.search.replace(/[?&]_rsc=[^&]*/, '')}` === path && url.searchParams.has('_rsc');
const markDocument = (page: Page) => page.evaluate(() => { (window as { sameDocument?: boolean }).sameDocument = true; });
const isSameDocument = (page: Page) => page.evaluate(() => (window as { sameDocument?: boolean }).sameDocument === true);

test('LEAVE-02 a refresh whose request fails keeps the page and what was typed, and is made again', async ({ page }) => {
  await page.goto('/contact');
  const search = page.getByTestId('contact-search-input');
  await waitForHydration(search);
  await search.fill('schedule');
  await markDocument(page);
  let away = true;
  let failed = 0;
  let answered = 0;
  await page.route(routerAsks('/contact'), (route) => {
    if (!away) { answered += 1; return route.continue(); }
    failed += 1;
    return route.abort('internetdisconnected');
  });
  await startRefresh(page);
  await expect.poll(() => failed, { message: 'the failed refresh is made again' }).toBeGreaterThan(1);
  // Nothing is busy between the tries
  await expect(page.getByTestId('header-preferences')).toHaveAttribute('aria-busy', 'false', { timeout: 900 });
  away = false;
  await expect.poll(() => answered).toBeGreaterThan(0);
  await expect(page.getByTestId('header-preferences')).toHaveAttribute('aria-busy', 'false');
  expect(await isSameDocument(page), 'the page was not loaded again').toBe(true);
  await expect(search).toHaveValue('schedule');
});

test.describe('while a refresh keeps failing', () => {
  /** Every refresh of `path` fails until the end of the test */
  async function failRefreshes(page: Page, path: string) {
    let failed = 0;
    await page.route(routerAsks(path), (route) => { failed += 1; return route.abort('internetdisconnected'); });
    return () => failed;
  }

  test('LEAVE-03 a filter, then a link of the menu go on at once', async ({ page }) => {
    await page.goto('/contact');
    const status = page.getByTestId('contact-filters').locator('xpath=.//input[@name="status"]/..//button[@role="combobox"]');
    await waitForHydration(status);
    await markDocument(page);
    const failed = await failRefreshes(page, '/contact');
    await startRefresh(page);
    await expect.poll(failed).toBeGreaterThan(0);
    await status.click();
    await page.locator(`[id="${await status.getAttribute('aria-controls')}"] [role="option"][data-value="open"]`).click();
    await expect(page).toHaveURL(/\/contact\?(.*&)?status=open/);

    // The filtered list keeps failing to refresh as well
    const failedAgain = await failRefreshes(page, new URL(page.url()).pathname + new URL(page.url()).search);
    await startRefresh(page);
    await expect.poll(failedAgain).toBeGreaterThan(0);
    await (await openMainNav(page)).locator('a[href="/videos"]').first().click();
    await expect(page).toHaveURL(/\/videos$/);
    await expect(page.getByTestId('videos-filters')).toBeVisible();
    // The page that was left is not asked for any more
    const before = failed() + failedAgain();
    await page.waitForTimeout(4500);
    expect(failed() + failedAgain()).toBe(before);
    expect(await isSameDocument(page), 'no page was loaded again').toBe(true);
  });

  test('LEAVE-04 a save goes through, and can be made again', async ({ page }) => {
    test.skip(!LOCAL_STACK, 'Removes the setting and its records from the stack');
    const path = '/moderation/review/kids/settings';
    const started = new Date().toISOString();
    await page.goto(path);
    const save = page.getByTestId('kids-settings-save');
    await waitForHydration(save);
    await markDocument(page);
    const failed = await failRefreshes(page, path);
    await startRefresh(page);
    await expect.poll(failed).toBeGreaterThan(0);
    try {
      // The values as they are: nothing changes for the other specs
      for (let n = 0; n < 2; n += 1) {
        const saved = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === path && !!r.request().headers()['next-action']);
        await save.click();
        expect((await saved).ok()).toBe(true);
        await expect(page.getByTestId('kids-settings').getByRole('status')).toBeVisible();
        await expect(save).toBeEnabled();
      }
      expect(await isSameDocument(page), 'the page was not loaded again').toBe(true);
    } finally {
      // The stack starts without this row, and no other spec saves it
      await stackSql(REPORTS, "DELETE FROM moderation_config WHERE key = 'kids_check'");
      await stackSql(REPORTS, `DELETE FROM moderation_actions WHERE action = 'kids_check_config' AND created_at >= '${started}'`);
    }
  });
});

test('LEAVE-05 a refresh answered with another page after the person moved on changes nothing', async ({ page }) => {
  await page.goto('/contact');
  await waitForHydration(page.getByTestId('contact-search-input'));
  await markDocument(page);
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  let answered = false;
  // The link has nothing fetched ahead, so its page is on its way when the answer comes
  let arrive = () => {};
  const onItsWay = new Promise<void>((resolve) => { arrive = resolve; });
  await page.route((url) => url.pathname === '/videos' && url.searchParams.has('_rsc'), async (route) => {
    if (route.request().headers()['next-router-prefetch'] === undefined) await onItsWay;
    await route.continue().catch(() => {});
  });
  await page.route(routerAsks('/contact'), async (route) => {
    await held;
    await route.fulfill({ contentType: 'text/html', body: '<h1>Another page</h1>' }).catch(() => {}); // given up meanwhile
    answered = true;
  });
  await startRefresh(page);
  const nav = await openMainNav(page);
  // The page moved to is asked for before the old one's answer comes
  const asked = page.waitForRequest((r) => new URL(r.url()).pathname === '/videos' && r.headers()['rsc'] === '1' && !r.headers()['next-router-prefetch']);
  await nav.locator('a[href="/videos"]').first().evaluate((el: HTMLElement) => el.click());
  await asked;
  answer();
  await expect.poll(() => answered).toBe(true);
  await page.waitForTimeout(300); // the refresh has read it
  arrive();
  await expect(page).toHaveURL(/\/videos$/);
  await page.waitForTimeout(1000);
  await expect(page.getByTestId('videos-filters')).toBeVisible();
  expect(await isSameDocument(page), 'the old page was not loaded').toBe(true);
});

test('LEAVE-06 an answer that cannot be read three times in a row loads the page', async ({ page }) => {
  await page.goto('/contact');
  await waitForHydration(page.getByTestId('contact-search-input'));
  await markDocument(page);
  let answered = 0;
  await page.route(routerAsks('/contact'), (route) => {
    if (route.request().headers()['next-router-prefetch'] !== undefined) return route.continue(); // the menu's link to this page
    answered += 1;
    return route.fulfill({ contentType: 'text/x-component', body: '0:{"broken' });
  });
  await startRefresh(page);
  await expect.poll(() => answered).toBe(2);
  expect(await isSameDocument(page), 'the page stays at first').toBe(true);
  await expect.poll(() => isSameDocument(page).catch(() => true), { message: 'the page is loaded again' }).toBe(false);
  expect(answered).toBe(3);
});
