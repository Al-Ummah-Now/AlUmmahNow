import { expect, test } from '@playwright/test';
import { consentCookie } from '../test-utils/consent';
import { LANGS, mockApi, signIn, waitForApp } from './harness';

/** A channel page: its name, tabs and all under them stay where they are while the page learns who is looking. */
const NAME = '[data-testid=channel-header-name]';
const WIDTHS = [320, 360, 412];
/** Who is looking, by their token in mock-server.mjs; `late-`: the server draws the page before it knows whether they subscribe */
const WHO = { 'a visitor': null, 'a member': 'member', 'a subscriber': 'subscriber', 'a member, answered late': 'late-member', 'a subscriber, answered late': 'late-subscriber', 'someone who helps run it': 'name-manager' };

for (const lang of LANGS) {
  for (const [who, token] of Object.entries(WHO)) {
    test(`${lang}: the name and the tabs of a channel stay in their place for ${who}`, async ({ context, page, baseURL }, info) => {
      test.skip(!info.project.name.startsWith('phone'), 'the name has little room on phones only');
      if (token) await signIn(context, baseURL!, { token, helps: token === 'name-manager' ? ['c8'] : [] });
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
        const subscribe = page.getByTestId('channel-subscribe-button');
        if (token === 'name-manager') {
          // Their buttons from the first paint, and never Subscribe
          await expect(page.getByTestId('channel-owner-actions')).toHaveAttribute('data-role', 'admin');
          await waitForApp(page);
          await expect(subscribe).toHaveCount(0);
        } else {
          await expect(subscribe).toBeDisabled();
          await waitForApp(page);
          await expect(subscribe).toBeEnabled();
          await expect(subscribe).toHaveAttribute('aria-pressed', String(!!token?.endsWith('subscriber')));
          await expect(page.getByTestId('channel-bell-button')).toHaveCount(token?.endsWith('subscriber') ? 1 : 0);
        }
        await page.waitForTimeout(500);
        const seen = await page.evaluate(() => (window as unknown as { __seen: string[] }).__seen);
        expect.soft(seen, `${width}px, from the first paint on`).toHaveLength(1);
      }
    });
  }
}
