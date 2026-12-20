/**
 * Admin tables fit the screen (owner 2026-12-20): no sideways scroll at 1280 or 1440 px, a short
 * value in each cell with the full one on hover and keyboard focus, and a Copy button on every
 * cell that copies the full value and says "Copied".
 */
import { test, expect } from './support/fixtures';

const PAGES = ['/moderation?status=pending', '/users', '/errors', '/operations/caption-jobs', '/operations/jobs', '/audit'];

test.describe('admin tables fit', () => {
  test.skip(({ isMobile }) => isMobile, 'phones stack the rows into cards');

  for (const width of [1280, 1440]) {
    test(`FIT-01 no table scrolls sideways at ${width} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      for (const path of PAGES) {
        await page.goto(path);
        await expect(page.locator('#main-content')).toBeVisible();
        const overflow = await page.evaluate(() => {
          const wide = [...document.querySelectorAll<HTMLElement>('#main-content table')]
            .filter((t) => t.offsetParent !== null)
            .map((t) => {
              const box = t.parentElement as HTMLElement;
              return { scroll: box.scrollWidth, client: box.clientWidth, table: t.scrollWidth, own: t.clientWidth };
            })
            .filter((m) => m.scroll > m.client + 1 || m.table > m.own + 1);
          const page = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
          return { wide, page };
        });
        expect(overflow, `${path} at ${width}px`).toEqual({ wide: [], page: false });
      }
    });
  }

  test('FIT-02 a date cell shows the short date; hover and keyboard focus show the full time and UTC; Copy copies it', async ({ page, context, browserName }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/moderation?status=pending');
    const cell = page.locator('#main-content table .aun-cell').filter({ has: page.locator('time') }).first();
    test.skip((await cell.count()) === 0, 'no pending report to show a date');
    const full = (await cell.getAttribute('data-full'))!;
    const shown = (await cell.locator('time').textContent())!;
    expect(full.length).toBeGreaterThan(shown.length);

    await cell.hover();
    const tip = page.getByTestId('control-tip-pop');
    await expect(tip).toBeVisible();
    await expect(tip).toContainText(full);
    await expect(tip).toContainText('UTC');

    const copy = cell.locator('button.aun-copy');
    await expect(copy).toBeVisible();
    await expect(copy).toHaveAccessibleName(`Copy ${full}`);
    // The keyboard: the Copy button is the cell's stop, and focusing it shows the full value too
    await page.mouse.move(0, 0);
    await copy.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(tip).toContainText(full);

    if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await copy.click();
    await expect(page.getByTestId('copied-toast')).toHaveText('Copied');
    if (browserName === 'chromium') expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(full);
  });
});
