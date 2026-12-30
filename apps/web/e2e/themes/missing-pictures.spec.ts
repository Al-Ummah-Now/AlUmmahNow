import { expect, test } from '@playwright/test';
import { LANGS, mockApi, signIn, waitForApp } from './harness';

/**
 * A listed video's picture can be gone, for up to a minute after the video was deleted (Home's lists are kept that long): its card
 * shows the placeholder, never a broken picture, also when the picture failed before the page's code was there. The same for a
 * channel's picture: its tile (Explore) shows the initial.
 */
const PAGES = { home: '', explore: '/explore', liked: '/library/liked' };

for (const [name, path] of Object.entries(PAGES)) {
  for (const lang of LANGS) {
    test(`a missing picture leaves the placeholder: ${name}, ${lang}`, async ({ context, page, baseURL }) => {
      test.setTimeout(120_000);
      await signIn(context, baseURL!, {});
      await mockApi(page);
      let asked = 0;
      await page.route(/\/thumb\//, (route) => { asked++; return route.fulfill({ status: 404, body: 'Not found' }); });
      await page.goto(`/${lang}${path}`, { timeout: 90_000 });
      await waitForApp(page);
      // Down the page and back: pictures further down load as they come near
      for (let i = 0; i < 8; i++) {
        await page.evaluate(() => window.scrollBy({ top: 700, behavior: 'instant' as ScrollBehavior }));
        await page.waitForTimeout(150);
      }
      expect(asked, 'the page has pictures').toBeGreaterThan(0);
      await expect.poll(() => page.evaluate(() => [...document.images]
        .filter((img) => img.complete && img.currentSrc.includes('/thumb/') && img.naturalWidth === 0 && img.getClientRects().length > 0)
        .map((img) => `${img.closest('[data-testid]')?.getAttribute('data-testid')} ${img.className} ${img.currentSrc}`.slice(0, 160))), { timeout: 5000 }).toEqual([]);
      expect(await page.locator('[data-testid=video-thumbnail-placeholder], [data-testid=hero-thumb-placeholder], [data-testid=channel-tile]').count()).toBeGreaterThan(0);
    });
  }
}
