/**
 * The Features dashboard (wiki AUN-FEATURES §3) in the real shell: a group card and the bar of groups move to the
 * group and focus its heading under the sticky bars, filters and search narrow together, a link to a row opens it
 * even after a filter hid it, and "Open settings" lands on the section. en and ar, 1440 and 390 px, no sideways
 * scroll. It never presses a switch, so it needs no shared state.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { storageStatePath } from './support/env';
import { expectDirection, setPreferences } from './support/ui';

test.use({ storageState: storageStatePath('superadmin'), contextOptions: { reducedMotion: 'reduce' } });

const heading = (page: Page, group: string) => page.locator(`#features-group-${group}`);

async function expectGroupInView(page: Page, group: string) {
  await expect(heading(page, group)).toBeFocused();
  await expect(page).toHaveURL(new RegExp(`/features#features-group-${group}$`));
  await expect
    .poll(async () => {
      const bar = await page.getByTestId('features-group-bar').boundingBox();
      const box = await heading(page, group).boundingBox();
      return !!bar && !!box && box.y >= bar.y + bar.height && box.y + box.height <= page.viewportSize()!.height;
    })
    .toBe(true);
}

/** A group in the bar, or under its More */
async function pressGroup(page: Page, group: string) {
  const strip = page.getByTestId('features-groups');
  await expect(strip).not.toHaveAttribute('data-measuring', /.*/);
  const tab = page.getByTestId(`features-group-tab-${group}`);
  if (await tab.isVisible()) return tab.click();
  await page.getByTestId('features-groups-more').click();
  await page.getByTestId(`features-groups-menu-${group}`).click();
}

for (const locale of ['en', 'ar'] as const) {
  for (const width of [1440, 390]) {
    test(`FEATDASH-01 groups, filters and links (${locale}, ${width}px)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await setPreferences(page, { locale, theme: 'dark' });
      await page.goto('/features');
      await expectDirection(page, locale);

      await page.locator('[data-testid="features-group-card"][data-group="live"]').click();
      await expectGroupInView(page, 'live');
      await pressGroup(page, 'islamic');
      await expectGroupInView(page, 'islamic');

      await page.getByTestId('features-filter-off').click();
      await expect(page.getByTestId('features-overview')).toHaveCount(0);
      await expect(page.locator('[data-testid="feature-row"][data-effective="true"]')).toHaveCount(0);
      await page.getByTestId('features-search').fill('zzzz');
      await expect(page.getByTestId('features-no-matches')).toBeVisible();

      // A link to a row the filter and the search hide
      await page.evaluate(() => {
        window.location.hash = '#captionsTranscribe';
      });
      const row = page.locator('#captionsTranscribe');
      await expect(row.getByTestId('feature-details')).toBeVisible();
      await expect(row).toBeInViewport();
      const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(sideways).toBeLessThanOrEqual(0);

      await row.getByTestId('feature-settings-link').click();
      await expect(page).toHaveURL(/\/captions-settings\/transcription\?focus=caption-transcription#caption-transcription$/);
      await expect(page.locator('#caption-transcription')).toBeInViewport();
    });
  }
}
