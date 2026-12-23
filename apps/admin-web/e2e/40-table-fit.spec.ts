/**
 * Admin tables fit the screen (owner 2026-12-20): no sideways scroll at 1280 or 1440 px, a short
 * value in each cell with the full one on hover and keyboard focus, and a Copy button on ids, emails,
 * URLs, keys, versions and error text that sits after the value, copies it whole and says "Copied".
 */
import { test, expect } from './support/fixtures';

const PAGES = ['/videos', '/moderation?status=pending', '/moderation/ai?tab=all', '/moderation/review?tab=history', '/users', '/errors', '/operations/caption-jobs', '/operations/jobs', '/audit'];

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

  test('FIT-02 a date cell shows the short date; hover and keyboard focus show the full time and UTC', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/moderation?status=pending');
    const cell = page.locator('#main-content table .aun-cell').filter({ has: page.locator('time') }).first();
    test.skip((await cell.count()) === 0, 'no pending report to show a date');
    const full = (await cell.getAttribute('data-full'))!;
    const shown = (await cell.locator('time').textContent())!;
    expect(full.length).toBeGreaterThan(shown.length);

    await cell.hover();
    // Every control on the page has its own (closed) bubble: the open one
    const tip = page.locator('[data-testid="control-tip-pop"][data-open]');
    await expect(tip).toBeVisible();
    await expect(tip).toContainText(full);
    await expect(tip).toContainText('UTC');

    // The keyboard: a date has no copy button, so the date itself is the stop
    await expect(cell.locator('button')).toHaveCount(0);
    await page.mouse.move(0, 0);
    await expect(tip).toHaveCount(0);
    await expect(cell).toHaveAttribute('tabindex', '0');
    await cell.focus();
    await expect(tip).toContainText(full);
    await page.keyboard.press('Shift+Tab');
    await expect(tip.filter({ hasText: full })).toHaveCount(0);
  });

  test('FIT-03 Copy sits after an id without covering it, and copies the whole id', async ({ page, context, browserName }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/moderation?status=pending');
    const copy = page.getByTestId('report-entity-copy').first();
    test.skip((await copy.count()) === 0, 'no pending report to show an id');
    const cell = page.locator('#main-content table .aun-cell').filter({ has: copy }).first();
    await cell.hover();
    const text = (await cell.locator('.aun-cell-text').boundingBox())!;
    const button = (await copy.boundingBox())!;
    expect(button.x, 'the button starts after the text ends').toBeGreaterThanOrEqual(text.x + text.width - 0.5);

    const full = (await cell.getAttribute('data-full'))!;
    await expect(copy).toHaveAccessibleName(`Copy ${full}`);
    if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await copy.click();
    await expect(page.getByTestId('copied-toast')).toHaveText('Copied');
    if (browserName === 'chromium') expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(full);
  });
});
