import { expect, test } from '@playwright/test';
import { LANGS, mockApi, signIn, waitForApp } from './harness';

/** What a page learns after its first paint (the account, a count, the channels) has its place from the start: nothing under it moves. */
const CHANNELS = ['Al-Noor Masjid Lessons', 'Tafsir'].map((title, i) => ({ id: `s${i}`, name: title, nameLocalized: { ar: i ? 'تفسير' : 'دروس مسجد النور الأسبوعية' }, isLive: false, hasNew: i === 0 }));
const PAGES = [
  { name: 'account settings', path: '/settings/privacy', watch: 'main h1, main h2', signedIn: true, there: '[data-testid="account-settings-header"]' },
  { name: 'watch history', path: '/history', watch: '[data-testid="watch-history-view-switch"]', signedIn: true, there: '.hx-row' },
  { name: 'subscriptions', path: '/subscriptions', watch: '[data-testid="feed-latest"], [data-testid="feed-empty"], [data-testid="feed-new"], [data-testid="feed-earlier"]', signedIn: true, there: '[data-testid="subscription-channel"]' },
  { name: 'page not found', path: '/nothing-here', watch: '.ep-help', signedIn: false, there: '[data-testid="error-back"]' },
];

for (const lang of LANGS) {
  for (const { name, path, watch, signedIn, there } of PAGES) {
    test(`nothing moves once it is on the page: ${name}, ${lang}`, async ({ context, page, baseURL }) => {
      if (signedIn) await signIn(context, baseURL!);
      await mockApi(page);
      await page.route(/\/api\/profile\/subscriptions\/menu/, (route) => route.fulfill({
        headers: { 'access-control-allow-origin': route.request().headers().origin ?? '*', 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'authorization, channelid, content-type' },
        json: { data: CHANNELS, total: CHANNELS.length, hasMore: false },
      }));
      // Slow enough for the words before the count to be drawn
      await page.route(/\/api\/watch-history(\?|$)/, async (route) => {
        await new Promise((done) => { setTimeout(done, 800); });
        const answer = await route.fetch();
        await route.fulfill({ response: answer, headers: { ...answer.headers(), 'access-control-allow-origin': baseURL! } }).catch(() => {});
      });
      // Somewhere to go back to
      await page.goto('about:blank');
      await page.addInitScript((selector) => {
        const seen: string[] = [];
        (window as unknown as { __seen: string[] }).__seen = seen;
        const look = () => {
          const item = document.querySelector(selector);
          // Not while the server's HTML still streams in, out of sight
          const now = item?.getClientRects().length && `${Math.round(item.getBoundingClientRect().top + scrollY)}`;
          if (now && seen.at(-1) !== now) seen.push(now);
          requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      }, watch);
      await page.goto(`/${lang}${path}`, { timeout: 90_000 });
      await waitForApp(page);
      await expect(page.locator(there).first()).toBeAttached();
      await page.waitForTimeout(2000);
      const seen = await page.evaluate(() => (window as unknown as { __seen: string[] }).__seen);
      expect(seen, `where it stood, from the first paint on: ${seen.join(', ')}`).toHaveLength(1);
    });
  }
}
