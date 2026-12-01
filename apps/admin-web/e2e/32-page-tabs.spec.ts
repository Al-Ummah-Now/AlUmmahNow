/**
 * Long admin pages split into tabs (owner, 2026-11-30: "pages like delivery should be split to tabs if not more
 * pages"). Delivery, Operations, Costs and Newsletter each have one tab bar (components/PageTabs.tsx): a nav of
 * links, the current one aria-current="page". Every tab is its own route, so a link, Back/Forward and a reload keep
 * it; the sidebar keeps one entry per area, the breadcrumb names the tab and ⌘K jumps to it. Keyboard, Arabic (right
 * to left) and a phone width (the page never scrolls sideways). Read-only: it opens pages and changes nothing.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { storageStatePath } from './support/env';
import { clippedTables, expectDirection, horizontalOverflow, setPreferences } from './support/ui';

test.use({ storageState: storageStatePath('superadmin'), contextOptions: { reducedMotion: 'reduce' } });

const AREAS = [
  { area: '/delivery', nav: 'delivery-tabs', tab: 'delivery-tab-', tabs: ['/delivery', '/delivery/live', '/delivery/jobs', '/delivery/troubleshooting', '/delivery/hdr'] },
  { area: '/operations', nav: 'ops-tabs', tab: 'ops-tab-', tabs: ['/operations', '/operations/worker', '/operations/d1', '/operations/r2', '/operations/queue', '/operations/kv', '/operations/do'] },
  { area: '/costs', nav: 'costs-tabs', tab: 'costs-tab-', tabs: ['/costs', '/costs/cloudflare', '/costs/trend', '/costs/fixed', '/costs/databases', '/costs/settings'] },
  { area: '/newsletter', nav: 'newsletter-tabs', tab: 'newsletter-tab-', tabs: ['/newsletter', '/newsletter/subscribers'] },
] as const;

async function ready(page: Page, nav: string) {
  const strip = page.getByTestId(nav);
  await expect(strip).toBeVisible({ timeout: 30_000 });
  await expect(strip).not.toHaveAttribute('data-measuring', /.*/);
  return strip;
}

test.describe('page tabs', () => {
  test.skip(({ isMobile }) => isMobile, 'viewports are set per test');

  test('TABS-01 Delivery: each tab is a link to its own route; Back, Forward and a reload keep the tab', async ({ page }) => {
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await page.goto('/delivery');
    const strip = await ready(page, 'delivery-tabs');
    await expect(strip).toHaveRole('navigation');
    await expect(strip).toHaveAccessibleName('Delivery sections');
    await expect(page.getByTestId('delivery-tab-overview')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('delivery-tab-jobs')).toHaveAttribute('href', '/delivery/jobs');

    await page.getByTestId('delivery-tab-jobs').click();
    await page.waitForURL(/\/delivery\/jobs$/);
    await expect(page.getByTestId('delivery-tab-jobs')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('delivery-tab-overview')).not.toHaveAttribute('aria-current', /.*/);
    // Only this tab's section is on the page
    await expect(page.getByTestId('delivery-jobs-section')).toBeVisible();
    await expect(page.getByTestId('delivery-speed')).toHaveCount(0);
    await expect(page.getByTestId('transcode-troubleshooting')).toHaveCount(0);

    await page.getByTestId('delivery-tab-hdr').click();
    await page.waitForURL(/\/delivery\/hdr$/);
    await expect(page.getByTestId('hdr-check')).toBeVisible();
    await expect(page.getByTestId('delivery-jobs-section')).toHaveCount(0);

    await page.goBack();
    await page.waitForURL(/\/delivery\/jobs$/);
    await expect(page.getByTestId('delivery-tab-jobs')).toHaveAttribute('aria-current', 'page');
    await page.goForward();
    await page.waitForURL(/\/delivery\/hdr$/);
    await page.reload();
    await expect(page.getByTestId('delivery-tab-hdr')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('hdr-check')).toBeVisible();
  });

  test('TABS-02 the sidebar keeps one entry per area (current on every tab) and the breadcrumb names the tab', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await page.goto('/delivery/troubleshooting');
    await ready(page, 'delivery-tabs');
    const sidebar = page.getByRole('navigation', { name: 'Main navigation' });
    await expect(sidebar.locator('a[href^="/delivery"]')).toHaveCount(1);
    await expect(sidebar.locator('a[href="/delivery"]')).toHaveAttribute('aria-current', 'page');
    const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
    await expect(crumbs.getByRole('link', { name: 'Delivery' })).toHaveAttribute('href', '/delivery');
    await expect(crumbs.locator('[aria-current="page"]')).toHaveText('Troubleshooting');
    await page.goto('/costs/fixed');
    await expect(crumbs.locator('[aria-current="page"]')).toHaveText('Fixed costs');
  });

  test('TABS-03 ⌘K jumps to a tab', async ({ page }) => {
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await page.goto('/dashboard');
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
    const input = page.getByTestId('command-input');
    await expect(input).toBeFocused();
    await input.fill('delivery transcodes');
    const option = page.getByTestId('command-option').filter({ hasText: 'Transcodes' });
    await expect(option).toHaveCount(1);
    await expect(option).toContainText('›');
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/delivery\/jobs$/);
    await expect(page.getByTestId('delivery-tab-jobs')).toHaveAttribute('aria-current', 'page');
  });

  test('TABS-04 keyboard: Tab reaches the tabs in order and Enter opens one', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await page.goto('/newsletter');
    await ready(page, 'newsletter-tabs');
    await page.getByTestId('newsletter-tab-issues').focus();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('newsletter-tab-subscribers')).toBeFocused();
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/newsletter\/subscribers$/);
    await expect(page.getByTestId('newsletter-tab-subscribers')).toHaveAttribute('aria-current', 'page');
  });

  for (const locale of ['en', 'ar'] as const) {
    test(`TABS-05 every tab of every split area opens at 390px in ${locale}: one row, mirrored in Arabic, no sideways page scroll, no table cut off`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await setPreferences(page, { locale, theme: 'dark' });
      for (const { nav, tabs } of AREAS) {
        for (const path of tabs) {
          await page.goto(path);
          const strip = await ready(page, nav);
          await expectDirection(page, locale);
          expect(await horizontalOverflow(page), `${path} ${locale}: the page scrolls sideways`).toBeLessThanOrEqual(0);
          // Nor is a table cut off inside its own box: tables stack on a phone (Transcodes' Retry was off screen)
          expect(await clippedTables(page), `${path} ${locale}: tables cut off at 390px`).toEqual([]);
          const links = strip.locator('a');
          const boxes = await links.evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { top: Math.round(r.top), left: r.left, right: r.right }; }));
          expect(new Set(boxes.map((b) => b.top)).size, `${path}: one row`).toBe(1);
          for (const b of boxes) expect(b.left >= -1 && b.right <= 391, `${path}: a tab inside the window`).toBe(true);
          // The first tab sits at the reading start: the left in English, the right in Arabic
          if (boxes.length > 1) expect(locale === 'ar' ? boxes[0].left > boxes[1].left : boxes[0].left < boxes[1].left, `${path}: tab order follows the reading direction`).toBe(true);
          await expect(strip.locator('[aria-current="page"]')).toHaveCount(1);
        }
      }
    });
  }
});
