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
  // Set off by the browser leaving: Playwright waits with every action from then on
  const started = page.waitForEvent('console', (message) => message.text() === 'refresh started');
  await page.evaluate(() => {
    const toggle = document.querySelector<HTMLElement>('[data-testid="theme-toggle"]')!;
    // eslint-disable-next-line no-restricted-syntax -- the browser's own event
    window.addEventListener('beforeunload', () => { setTimeout(() => { toggle.click(); console.log('refresh started'); }, 200); }, { once: true });
  });
  const asked = page.waitForRequest((r) => r.isNavigationRequest() && new URL(r.url()).pathname === '/dashboard');
  const left = page.goto('/dashboard').then(() => 'left', (error: Error) => error.message.split('\n')[0]);
  await asked;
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

test('LEAVE-07 an answer that breaks off after its first part keeps the page, and is asked for again', async ({ page }) => {
  // What the browser does when it leaves the page, or the connection drops, while an answer comes in
  await page.addInitScript(() => {
    const original = window.fetch;
    const state = window as unknown as { breakAnswers?: boolean; broken: number };
    state.broken = 0;
    window.fetch = async (input, init) => {
      const response = await original(input, init);
      const url = new URL(response.url || String(input), location.href);
      const asked = new Headers(init?.headers);
      if (!state.breakAnswers || !url.searchParams.has('_rsc') || asked.has('next-router-prefetch')) return response;
      const bytes = new Uint8Array(await response.arrayBuffer());
      // Up to the line the router starts from: what follows never comes
      const text = new TextDecoder('latin1').decode(bytes);
      const root = /(^|\n)0:/.exec(text)!;
      const end = text.indexOf('\n', root.index + 1) + 1;
      state.broken += 1;
      state.breakAnswers = false;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.slice(0, end));
          setTimeout(() => controller.error(new TypeError('Load failed')), 100);
        },
      });
      return Object.defineProperty(new Response(body, { status: response.status, headers: response.headers }), 'url', { value: response.url });
    };
  });
  await page.goto('/contact');
  const search = page.getByTestId('contact-search-input');
  await waitForHydration(search);
  await search.fill('schedule');
  await markDocument(page);
  await page.evaluate(() => { (window as unknown as { breakAnswers: boolean }).breakAnswers = true; });
  let answered = 0;
  page.on('response', (r) => { if (routerAsks('/contact')(new URL(r.url())) && r.request().headers()['next-router-prefetch'] === undefined) answered += 1; });
  await startRefresh(page);
  await expect.poll(() => page.evaluate(() => (window as unknown as { broken: number }).broken)).toBe(1);
  await expect.poll(() => answered, { message: 'asked for again' }).toBe(2);
  await expect(page.getByTestId('header-preferences')).toHaveAttribute('aria-busy', 'false');
  await expect(search).toHaveValue('schedule');
  expect(await isSameDocument(page), 'the page was not loaded again').toBe(true);
});

test('LEAVE-08 a refresh on its way when the browser leaves is given up', async ({ page, browserName }) => {
  await page.goto('/contact');
  await waitForHydration(page.getByTestId('contact-search-input'));
  let answerRefresh = () => {};
  const refreshHeld = new Promise<void>((resolve) => { answerRefresh = resolve; });
  let answerPage = () => {};
  const pageHeld = new Promise<void>((resolve) => { answerPage = resolve; });
  await page.route(routerAsks('/contact'), async (route) => {
    if (route.request().headers()['next-router-prefetch'] !== undefined) return route.continue();
    await refreshHeld;
    // Another page: followed, it would load in place of the one the person goes to
    return route.fulfill({ contentType: 'text/html', body: '<h1>Another page</h1>' }).catch(() => {}); // given up meanwhile
  });
  await page.route('**/dashboard', async (route) => {
    await pageHeld;
    await route.continue().catch(() => {});
  });
  const isRefresh = routerAsks('/contact');
  let refreshes = 0;
  const oldPageLoads: string[] = [];
  const refreshing = page.waitForRequest((r) => isRefresh(new URL(r.url())) && !r.headers()['next-router-prefetch']);
  page.on('request', (r) => {
    const url = new URL(r.url());
    if (isRefresh(url) && !r.headers()['next-router-prefetch']) refreshes += 1;
    if (r.isNavigationRequest() && r.frame() === page.mainFrame() && url.pathname === '/contact') oldPageLoads.push(r.url());
  });
  await startRefresh(page);
  const refresh = await refreshing;
  const givenUp = page.waitForEvent('requestfailed', (r) => r === refresh);
  const asked = page.waitForRequest((r) => r.isNavigationRequest() && new URL(r.url()).pathname === '/dashboard');
  const left = page.goto('/dashboard').then(() => 'left', (error: Error) => error.message.split('\n')[0]);
  await asked;
  await givenUp;
  answerRefresh();
  // The next page takes longer than the wait before the page is refreshed again (1 s)
  // No second refresh is expected in WebKit: it refuses every request from the moment it starts to leave a page, so the
  // refresh fails unsent and no answer can ask for the old page. That page must stay unloaded there as well
  if (browserName === 'webkit') await page.waitForTimeout(1500);
  else await expect.poll(() => refreshes, { message: 'refreshed again while the browser is leaving' }).toBeGreaterThan(1);
  await page.waitForTimeout(500);
  expect(oldPageLoads, 'the old page is not loaded while the browser is leaving it').toEqual([]);
  answerPage();
  expect(await left).toBe('left');
  await expect(page).toHaveURL(/\/dashboard$/);
  expect(oldPageLoads, 'nor after the next page came').toEqual([]);
});

test('LEAVE-09 a page that stays after all is not left waiting, and is refreshed later', async ({ page }) => {
  await page.goto('/contact');
  const search = page.getByTestId('contact-search-input');
  await waitForHydration(search);
  await search.fill('schedule');
  await markDocument(page);
  let asked = 0;
  await page.route(routerAsks('/contact'), async (route) => {
    if (route.request().headers()['next-router-prefetch'] !== undefined) return route.continue();
    asked += 1;
    if (asked > 1) return route.continue();
    return undefined; // never answered
  });
  await startRefresh(page);
  await expect.poll(() => asked).toBe(1);
  // What a link to a download, or "stay on this page", comes to
  // eslint-disable-next-line no-restricted-syntax -- the browser's own event
  await page.evaluate(() => { window.dispatchEvent(new Event('beforeunload')); });
  await expect(page.getByTestId('header-preferences')).toHaveAttribute('aria-busy', 'false');
  await expect.poll(() => asked, { message: 'refreshed later' }).toBe(2);
  await expect(page.getByTestId('header-preferences')).toHaveAttribute('aria-busy', 'false');
  await expect(search).toHaveValue('schedule');
  expect(await isSameDocument(page), 'the page was not loaded again').toBe(true);
});

test.describe('a refresh is given up because the browser leaves, and the page stays after all: it goes on refreshing', () => {
  for (const stays of ['Stop is pressed', 'the link is a download', 'the person answers to stay'] as const) {
    test(`LEAVE-13 ${stays}`, async ({ page }) => {
      await page.goto('/contact');
      const search = page.getByTestId('contact-search-input');
      await waitForHydration(search);
      await search.click(); // a browser asks "leave this page?" only on a page that was used
      await search.fill('schedule');
      await markDocument(page);
      const isRefresh = routerAsks('/contact');
      let asked = 0;
      let answered = 0;
      await page.route(isRefresh, async (route) => {
        if (route.request().headers()['next-router-prefetch'] !== undefined) return route.continue();
        asked += 1;
        if (asked > 1) return route.continue();
        return undefined; // never answered: on its way when the browser leaves
      });
      page.on('response', (r) => { if (isRefresh(new URL(r.url())) && r.request().headers()['next-router-prefetch'] === undefined && r.ok()) answered += 1; });
      await page.route('**/dashboard', () => {}); // never answered
      await page.route('**/leave-13-file', (route) => route.fulfill({
        headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="file.bin"' }, body: 'file',
      }));
      const questions: string[] = [];
      page.on('dialog', async (dialog) => { questions.push(dialog.type()); await dialog.dismiss(); });
      await startRefresh(page);
      await expect.poll(() => asked).toBe(1);

      const leaves = page.waitForRequest((r) => r.isNavigationRequest() && /\/(dashboard|leave-13-file)$/.test(r.url())).catch(() => null);
      // From inside the page: Playwright waits with every action once the browser is leaving
      await page.evaluate((how) => {
        if (how === 'the person answers to stay') {
          // eslint-disable-next-line no-restricted-syntax -- the browser's own event
          window.addEventListener('beforeunload', (event) => { event.preventDefault(); event.returnValue = 'stay'; }, { once: true });
        }
        const link = document.createElement('a');
        link.href = how === 'the link is a download' ? '/leave-13-file' : '/dashboard';
        document.body.append(link);
        setTimeout(() => link.click(), 0);
        if (how === 'Stop is pressed') setTimeout(() => window.stop(), 400);
      }, stays);
      // eslint-disable-next-line no-restricted-syntax -- the browser's own question
      if (stays === 'the person answers to stay') await expect.poll(() => questions).toEqual(['beforeunload']);
      else expect(await leaves, 'the browser was leaving').not.toBeNull();

      await expect.poll(() => answered, { message: 'the refresh that was given up is made again, and answered' }).toBe(1);
      await expect(page.getByTestId('header-preferences')).toHaveAttribute('aria-busy', 'false');
      await startRefresh(page);
      await expect.poll(() => answered, { message: 'and so is the next one' }).toBe(2);
      await expect(page.getByTestId('header-preferences')).toHaveAttribute('aria-busy', 'false');
      await expect(page).toHaveURL(/\/contact$/);
      await expect(search).toHaveValue('schedule');
      expect(await isSameDocument(page), 'the page was not loaded again').toBe(true);
    });
  }
});

test.describe('an answer that asks for a whole page while the browser is leaving', () => {
  /** Every refresh of /contact is answered with another page, as after a release. Returns how many were made */
  async function answerWithAnotherPage(page: Page) {
    let refreshes = 0;
    await page.route(routerAsks('/contact'), (route) => {
      if (route.request().headers()['next-router-prefetch'] !== undefined) return route.continue();
      refreshes += 1;
      return route.fulfill({ contentType: 'text/html', body: '<h1>Another page</h1>' });
    });
    return () => refreshes;
  }
  /** What a link to a download, Stop or "stay on this page" comes to: the browser says it leaves, and the page stays */
  // eslint-disable-next-line no-restricted-syntax -- the browser's own event
  const leaveAndStay = (page: Page) => page.evaluate(() => { window.dispatchEvent(new Event('beforeunload')); });

  test.beforeEach(async ({ page }) => {
    await page.clock.install();
    await page.goto('/contact');
    await waitForHydration(page.getByTestId('contact-search-input'));
    await markDocument(page);
  });

  test('LEAVE-10 a page that stays after all is loaded once leaving is over', async ({ page }) => {
    const refreshes = await answerWithAnotherPage(page);
    await leaveAndStay(page);
    await startRefresh(page);
    await expect.poll(refreshes, { message: 'refreshed again meanwhile' }).toBeGreaterThan(1);
    expect(await isSameDocument(page), 'the page waits').toBe(true);
    await page.clock.fastForward(31_000);
    await expect.poll(() => isSameDocument(page).catch(() => true), { message: 'the page is loaded', timeout: 20_000 }).toBe(false);
    await expect(page.getByTestId('contact-search-input')).toBeVisible();
  });

  test('LEAVE-11 a page the browser shows again from memory is loaded without that wait', async ({ page }) => {
    const refreshes = await answerWithAnotherPage(page);
    await leaveAndStay(page);
    await startRefresh(page);
    await expect.poll(refreshes).toBeGreaterThan(1);
    expect(await isSameDocument(page), 'the page waits').toBe(true);
    // eslint-disable-next-line no-restricted-syntax -- the browser's own event
    await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); });
    await expect.poll(() => isSameDocument(page).catch(() => true), { message: 'the page is loaded', timeout: 20_000 }).toBe(false);
  });

  test('LEAVE-12 a link pressed meanwhile is not held back, also when it needs a whole page', async ({ page }) => {
    const refreshes = await answerWithAnotherPage(page);
    await page.route((url) => url.pathname === '/videos' && url.searchParams.has('_rsc'), (route) => route.fulfill({ contentType: 'text/html', body: '<h1>Another page</h1>' }));
    await leaveAndStay(page);
    await startRefresh(page);
    await expect.poll(refreshes).toBeGreaterThan(1);
    const link = (await openMainNav(page)).locator('a[href="/videos"]').first();
    await expect(link).toBeVisible();
    // Else the refresh loaded the old page, and what follows would pass without the link's own load
    expect(await isSameDocument(page), 'the old page was not loaded before the link').toBe(true);
    await link.click();
    await expect(page).toHaveURL(/\/videos$/);
    await expect(page.getByTestId('videos-filters')).toBeVisible();
    expect(await isSameDocument(page), 'the page the person asked for was loaded').toBe(false);
  });
});
