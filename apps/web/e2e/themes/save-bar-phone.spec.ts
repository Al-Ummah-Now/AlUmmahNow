import { test, expect, type Page } from '@playwright/test';
import { applyTheme, LANGS, mockApi, signIn } from './harness';

/**
 * A page's Save bar on a phone ends where the screen does: on the tab bar where the page has one, on the bottom edge
 * (safe area included) where it has none, as on Studio's video edit page. Nothing of the page shows below it, however
 * far the page is scrolled. The distance is one shared value, --tabbar-space (theme/system.css).
 *
 *   SHOTS_DIR=... pnpm exec playwright test -c playwright.themes.config.ts save-bar-phone --project=phone
 */
const SHOTS = process.env.SHOTS_DIR;
/** An iPhone's home indicator: the browser reports it as env(safe-area-inset-bottom) */
const HOME_INDICATOR = 34;

const PAGES = [
  { name: 'video-edit', path: 'content/videos/v1/edit', bar: '[data-testid="studio-edit-actions"]', tabbar: false },
  { name: 'layout', path: 'customisation/layout', bar: '[data-save-bar]', tabbar: true },
  { name: 'post-new', path: 'content/posts/new', bar: '[data-save-bar]', tabbar: true },
] as const;

/** Where the bar ends, where it must end, and what of the page can be seen or tapped below it. */
const below = (page: Page, selector: string) =>
  page.locator(selector).last().evaluate((bar) => {
    const box = bar.getBoundingClientRect();
    const tabs = document.querySelector('nav.tabbar')?.getBoundingClientRect();
    const seen = new Set<string>();
    for (let y = Math.ceil(box.bottom) + 1; y < innerHeight; y += 3) {
      for (let x = 8; x < innerWidth; x += 24) {
        const el = document.elementFromPoint(x, y);
        // An element that holds the bar itself is only the page's background
        if (el && !bar.contains(el) && !el.contains(bar) && !el.closest('nav.tabbar')) seen.add(`${el.tagName.toLowerCase()}.${String(el.className).slice(0, 60)}`);
      }
    }
    const buttons = [...bar.querySelectorAll('button')].map((b) => b.getBoundingClientRect().bottom);
    const scrolls = document.documentElement.scrollHeight - innerHeight > 200;
    return { scrolls, bottom: Math.round(box.bottom), end: Math.round(tabs?.height ? tabs.top : innerHeight), lowestButton: Math.max(...buttons), seen: [...seen] };
  });

/** Scrolls the page and whatever frame inside it scrolls to a share of the way down. */
const scrollTo = async (page: Page, share: number) => {
  await page.evaluate((s) => {
    for (const el of [document.scrollingElement!, ...document.querySelectorAll('main, #page-content, [data-studio-scroll]')]) {
      el.scrollTop = (el.scrollHeight - el.clientHeight) * s;
    }
  }, share);
  await page.waitForTimeout(100);
};

for (const lang of LANGS) {
  for (const entry of PAGES) {
    test(`${entry.name} ${lang}: nothing of the page shows below its Save bar`, async ({ context, page, baseURL }, info) => {
      test.skip(info.project.name !== 'phone', 'phone layout');
      await page.setViewportSize({ width: 390, height: 844 });
      await signIn(context, baseURL!, { channel: true });
      const cookie = (await context.cookies()).find(({ name }) => name === 'al_ummah_session')!;
      await context.addCookies([{ ...cookie, value: cookie.value.replace('local-sweep-token', 'c1-owner') }]);
      await mockApi(page);
      // The video's captions, audio tracks and checks: none here (the page shows their error lines)
      await page.route(/\/api\/videos\/v1\/./, (route) => route.fulfill({ status: 404, headers: { 'access-control-allow-origin': baseURL!, 'access-control-allow-credentials': 'true' }, json: { success: false } }));
      await page.goto(`/${lang}/studio/c1/${entry.path}`);
      await expect(page.locator(entry.bar).last()).toBeVisible({ timeout: 60_000 });
      await applyTheme(page, 'fawanees', 'dark');
      // The page this is about really has, or has not, the tab bar
      await expect(page.locator('nav.tabbar')).toHaveCount(entry.tabbar ? 1 : 0);

      const cdp = await context.newCDPSession(page);
      for (const inset of [0, HOME_INDICATOR]) {
        await cdp.send('Emulation.setSafeAreaInsetsOverride' as never, { insets: { bottom: inset, bottomMax: inset } } as never);
        for (const share of [0, 0.5, 1]) {
          await scrollTo(page, share);
          const at = `${entry.name} ${lang}, ${share * 100}% down, safe area ${inset}px`;
          const r = await below(page, entry.bar);
          expect(r.seen, `${at}: shows below the bar`).toEqual([]);
          // Halfway down the bar is stuck to the end of the screen; at its end a page with the tab bar may have padding below it
          expect(r.bottom - r.end, `${at}: the bar ends at ${r.bottom}, not ${r.end}`).toBeLessThanOrEqual(1);
          if (!entry.tabbar || (share === 0.5 && r.scrolls)) expect(r.end - r.bottom, `${at}: the bar ends at ${r.bottom}, not ${r.end}`).toBeLessThanOrEqual(1);
          expect(r.lowestButton, `${at}: Save under the home indicator`).toBeLessThanOrEqual(844 - inset);
          if (SHOTS && share === 0.5) await page.screenshot({ path: `${SHOTS}/save-bar-${entry.name}-${lang}-390${inset ? '-safe-area' : ''}.png`, animations: 'disabled' });
        }
      }
    });
  }
}
