import { expect, test } from '@playwright/test';
import { consentCookie } from '../test-utils/consent';
import { LANGS, mockApi, signIn, waitForApp } from './harness';

/** A channel page: its name, tabs and all under them stay where they are while the page learns who is looking. */
const NAME = '[data-testid=channel-header-name]';
const WIDTHS = [320, 360, 412];

for (const lang of LANGS) {
  for (const who of ['a visitor', 'a member'] as const) {
    test(`${lang}: the name and the tabs of a channel stay in their place for ${who}`, async ({ context, page, baseURL }, info) => {
      test.skip(!info.project.name.startsWith('phone'), 'the name has little room on phones only');
      if (who === 'a member') await signIn(context, baseURL!);
      else await context.addCookies([consentCookie(baseURL!)]);
      await mockApi(page);
      // Slow enough for the time before the page knows who is looking to be drawn
      await page.route('**/api/session', async (route) => {
        await new Promise((done) => { setTimeout(done, 800); });
        await route.continue().catch(() => {});
      });
      await page.addInitScript((name) => {
        const seen: string[] = [];
        (window as unknown as { __seen: string[] }).__seen = seen;
        const look = () => {
          const [title, tabs] = [document.querySelector(name), document.querySelector('[role=tablist]')];
          if (title?.getClientRects().length && tabs?.getClientRects().length) {
            const now = `name ${Math.round(title.getBoundingClientRect().height)}px high, tabs at ${Math.round(tabs.getBoundingClientRect().top + scrollY)}`;
            if (seen.at(-1) !== now) seen.push(now);
          }
          requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      }, NAME);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 800 });
        await page.goto(`/${lang}/@noor-visited`);
        await expect(page.getByTestId('channel-subscribe-button')).toBeDisabled();
        await waitForApp(page);
        await expect(page.getByTestId('channel-subscribe-button')).toBeEnabled();
        await page.waitForTimeout(500);
        const seen = await page.evaluate(() => (window as unknown as { __seen: string[] }).__seen);
        expect.soft(seen, `${width}px, from the first paint on`).toHaveLength(1);
      }
    });
  }
}
