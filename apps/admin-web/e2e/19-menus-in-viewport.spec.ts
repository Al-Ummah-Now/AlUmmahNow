/**
 * No menu or popup renders outside the screen (owner decision 2026-11-13; docs/design/NAV.md):
 * the header account menu, the main navigation drawer and a search picker's suggestions, at phone
 * widths (320 / 375 / 414) and a landscape phone, in English (LTR) and Arabic (RTL).
 */
import { test, expect } from './support/fixtures';
import type { Locator, Page } from '@playwright/test';
import { openPressedAt } from './support/press-moment';
import { setPreferences } from './support/ui';

const VIEWPORTS = [
  { width: 320, height: 640 },
  { width: 375, height: 667 },
  { width: 414, height: 896 },
  { width: 844, height: 390 },
] as const;

async function expectInViewport(page: Page, popup: Locator, what: string) {
  await expect(popup, what).toBeVisible();
  await page.waitForTimeout(150);
  const box = (await popup.boundingBox())!;
  const vp = page.viewportSize()!;
  expect.soft(box.x, `${what}: left edge`).toBeGreaterThanOrEqual(-1);
  expect.soft(box.y, `${what}: top edge`).toBeGreaterThanOrEqual(-1);
  expect.soft(box.x + box.width, `${what}: right edge`).toBeLessThanOrEqual(vp.width + 1);
  expect.soft(box.y + box.height, `${what}: bottom edge`).toBeLessThanOrEqual(vp.height + 1);
  expect.soft(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${what}: page scrolls sideways`).toBeLessThanOrEqual(0);
}

test.describe('menus stay inside the viewport', () => {
  test.skip(({ isMobile }) => isMobile, 'viewports are set per test');

  for (const vp of VIEWPORTS) {
    for (const locale of ['en', 'ar'] as const) {
      test(`MENU-VP ${vp.width}×${vp.height} ${locale}`, async ({ page }) => {
        await page.setViewportSize(vp);
        await setPreferences(page, { locale });
        await page.goto('/moderation');

        // The bar has no room for the QA / STAGE badge below 480px: it stands on the logo. Beside it, the logo was
        // squeezed away, and with WebKit's scrollbar the page scrolled sideways
        if (vp.width < 480) {
          const header = page.locator('header.aun-header');
          const logo = (await header.locator('.aun-brand').boundingBox())!;
          expect.soft(logo.width, 'the logo is whole').toBeGreaterThanOrEqual(32);
          const badge = header.locator('.aun-env');
          if (await badge.count()) {
            const mark = (await badge.boundingBox())!;
            expect.soft(mark.x, 'the badge is on the logo').toBeGreaterThanOrEqual(logo.x - 1);
            expect.soft(mark.x + mark.width, 'the badge is on the logo').toBeLessThanOrEqual(logo.x + logo.width + 1);
          }
        }

        // No control in the bar lies over another (Search lay over the bell at 320px)
        if (vp.width < 640) {
          const over = await page.locator('header.aun-header').evaluate((header) => {
            const boxes = [...header.querySelectorAll('button, a')].filter((el) => el.getClientRects().length && !el.closest('[popover]')).map((el) => ({ name: el.getAttribute('data-testid') ?? el.getAttribute('aria-label') ?? el.textContent, box: el.getBoundingClientRect() }));
            return boxes.flatMap((a, i) => boxes.slice(i + 1).filter((b) => Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left) > 1).map((b) => `${a.name} / ${b.name}`));
          });
          expect.soft(over, 'controls over each other').toEqual([]);
          await expect(page.locator('[data-aun-bottom-bar]').getByRole('button').first(), 'Search is in the bottom bar').toBeVisible();
        }

        // the account menu in the top bar
        const trigger = page.getByTestId('account-menu-trigger');
        await trigger.click();
        await expectInViewport(page, page.getByTestId('account-menu'), 'account menu');
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('account-menu')).toBeHidden();

        // a search picker's suggestions (they open with the first page on focus)
        const reporter = page.getByTestId('moderation-reporter-input');
        if (await reporter.isVisible()) {
          await reporter.click();
          await expectInViewport(page, page.getByTestId('moderation-reporter-popup'), 'reporter picker suggestions');
          await reporter.press('Escape');
        }
      });
    }
  }
});

/**
 * The page is on screen before its scripts are there: a tap on Menu or Search in that moment is answered as soon as they are
 * (src/lib/forms/keep-click-before-hydration.ts). The scripts are held until the tap was made.
 */
test.describe('a tap before the page is ready', () => {
  test.skip(({ isMobile }) => isMobile, 'viewports are set per test');

  for (const { button, opens, width } of [{ button: 'nav-open', opens: 'admin-sidebar', width: 390 }, { button: 'command-open-icon', opens: 'command-input', width: 900 }] as const) {
    test(`EARLY-TAP ${button} opens once the scripts arrive`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      await page.route(/\/_next\/static\/.*\.js/, async (route) => {
        await held;
        await route.continue();
      });
      await page.goto('/moderation', { waitUntil: 'commit' });
      const target = page.getByTestId(button);
      await expect(target).toBeVisible();
      await target.click();
      await expect(page.getByTestId(opens)).toBeHidden();
      release();
      await expect(page.getByTestId(opens)).toBeVisible();
    });
  }

  // React has the button already, but the page's first effects (one closed the menu again) have not run
  test('EARLY-TAP nav-open stays open when pressed before the first effects', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    for (let i = 0; i < 4; i++) {
      const own = await openPressedAt(page, '/moderation', 'gap', 'nav-open');
      await expect(own.getByTestId('admin-sidebar')).toBeVisible();
      await own.waitForTimeout(500);
      await expect(own.getByTestId('nav-open').first()).toHaveAttribute('aria-expanded', 'true');
      await own.close();
    }
  });
});

/**
 * Below 200px the bell is in the menu, and the menu button gets a dot once the unread count is there: its icon is drawn anew.
 * A press that began on the old icon and ended on the new one was no click, and the menu stayed closed.
 */
test.describe('the unread count arrives while the menu button is held down', () => {
  test.skip(({ isMobile }) => isMobile, 'viewports are set per test');

  for (const locale of ['en', 'ar'] as const) {
    test(`HEADER-HELD ${locale}`, async ({ page }) => {
      let arrive!: () => void;
      const held = new Promise<void>((resolve) => { arrive = resolve; });
      let asked = false;
      await page.route(/\/api\/notifications(\?|$)/, async (route) => {
        asked = true;
        await held;
        await route.fulfill({ json: { ok: true, data: { items: [], unread: 3, nextCursor: null } } }).catch(() => {}); // a later request replaced it
      });
      await page.setViewportSize({ width: 195, height: 640 });
      await setPreferences(page, { locale });
      await page.goto('/moderation');
      await expect.poll(() => asked, 'the page asks for the count').toBe(true);
      const button = page.getByTestId('nav-open');
      const box = (await button.boundingBox())!;
      const name = await button.getAttribute('aria-label');
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      arrive();
      await expect(button, 'the button tells of the unread ones').not.toHaveAttribute('aria-label', name!);
      await page.mouse.up();
      await expect(page.getByTestId('header-more')).toBeVisible();
    });
  }
});

/**
 * Larger text (docs/design/NAV.md "Larger text"): the bar's breakpoints are in rem, so a phone with larger text lays out as
 * a narrower one: 320px at 200% is 160px here, 390px at 200% 195px, 320px at 150% 213px, 320px at 130% 246px, 406px at 130% 312px
 * (19.5rem: in English nothing has left the bar yet).
 */
test.describe('larger text on a phone: controls leave the bar for the menu', () => {
  test.skip(({ isMobile }) => isMobile, 'viewports are set per test');

  for (const signedIn of [true, false]) {
    test.describe(signedIn ? 'signed in' : 'signed out', () => {
      if (!signedIn) test.use({ storageState: { cookies: [], origins: [] } });
      for (const width of [160, 195, 213, 246, 300, 312, 320] as const) {
        for (const locale of ['en', 'ar'] as const) {
          test(`HEADER-TEXT ${width} ${locale}`, async ({ page }) => {
            await page.setViewportSize({ width, height: 640 });
            await setPreferences(page, { locale });
            await page.goto(signedIn ? '/moderation' : '/login?error=auth_failed');
            const header = page.locator('header.aun-header');
            await expect(header.locator(signedIn ? '.aun-acct-btn' : '.aun-signin').first()).toBeVisible();
            const bar = await header.evaluate((el) => {
              const boxes = [...el.querySelectorAll<HTMLElement>('button, a')].filter((b) => b.getClientRects().length && !b.closest('[popover]')).map((b) => ({ name: b.className, box: b.getBoundingClientRect() }));
              const width = document.documentElement.clientWidth;
              const wide = [...document.querySelectorAll<HTMLElement>('body *')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 1 && (r.right > width + 1 || r.left < -1) && getComputedStyle(e).position !== 'fixed'; });
              return {
                width,
                wide: wide.slice(-4).map((e) => `${e.tagName} ${String(e.className).slice(0, 80)} "${(e.textContent ?? '').slice(0, 30)}" ${Math.round(e.getBoundingClientRect().width)}px`),
                sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                over: boxes.flatMap((a, i) => boxes.slice(i + 1).filter((b) => Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left) > 0.5).map((b) => `${a.name} / ${b.name}`)),
                out: boxes.filter((b) => b.box.left < 0 || b.box.right > width).map((b) => b.name),
                small: boxes.filter((b) => b.box.height < 39.5).map((b) => b.name),
                logo: el.querySelector('.aun-brand-mark')!.getBoundingClientRect().width,
              };
            });
            expect.soft(bar.sideways, `the page does not scroll sideways: ${bar.wide.join(' | ')}`).toBeLessThanOrEqual(0);
            expect.soft(bar.over, 'controls over each other').toEqual([]);
            expect.soft(bar.out, 'controls outside the screen').toEqual([]);
            expect.soft(bar.small, 'every control is 40px tall').toEqual([]);
            expect.soft(bar.logo, 'the logo keeps its size').toBeGreaterThanOrEqual(31.5);

            const controls = { mode: '.aun-mode', lang: '.aun-lang', ...(signedIn ? { bell: '.aun-bell' } : {}) };
            const inBar = Object.fromEntries(await Promise.all(Object.entries(controls).map(async ([name, sel]) => [name, await header.locator(sel).first().isVisible()] as const)));
            const left = Object.values(inBar).includes(false);
            const more = page.getByTestId('header-more');
            if (!signedIn) await expect.soft(header.locator('.aun-menu-btn'), 'a menu button only while something is in the menu').toBeVisible({ visible: left });
            if (left) {
              await (signedIn ? page.getByTestId('nav-open') : header.locator('.aun-menu-btn')).click();
              await expect(more).toBeVisible();
            }
            for (const [name, shown] of Object.entries(inBar)) await expect.soft(more.locator(`.aun-more-${name}`), `${name}: in the bar or in the menu, once`).toBeVisible({ visible: !shown });
            if (bar.width >= 320) expect(left, 'nothing leaves the bar at the normal text size').toBe(false);
            if (left) {
              const before = await page.locator('html').getAttribute('class');
              await more.locator('.aun-more-mode').click();
              await expect.poll(() => page.locator('html').getAttribute('class'), { message: 'light/dark works from the menu' }).not.toBe(before);
            }
          });
        }
      }
    });
  }
});
