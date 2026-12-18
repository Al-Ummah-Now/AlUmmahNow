/**
 * Mobile apps tabs (owner 2026-12-15: "split that page into tabs"): Apple · Android · Attestation · Published files ·
 * History, the tab in the URL (?tab=).
 * - each tab opens from its link, Back and Forward move between tabs, a reload keeps the tab;
 * - a related-settings link to a section (?tab=&focus=&#anchor) opens the tab holding it, and the section shows;
 * - an edit on one tab survives a trip to other tabs, and its tab carries the unsaved mark;
 * - Save from another tab with a value to fix opens the tab with the problem, marks it and focuses the field;
 *   nothing is saved (Discard puts the draft back);
 * - Published files: long lines wrap inside each file's box and Served sits beside every path, on desktop and phone.
 * en and ar. It never saves, so it needs no shared state.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { storageStatePath } from './support/env';
import { setPreferences } from './support/ui';

test.use({ storageState: storageStatePath('superadmin') });

const TABS = ['apple', 'android', 'attestation', 'files', 'history'] as const;

async function expectTab(page: Page, tab: (typeof TABS)[number]) {
  await expect(page.getByTestId('mobile-apps-panel')).toHaveAttribute('data-tab', tab);
  await expect(page.getByTestId(`mobile-apps-tab-${tab}`).or(page.getByTestId(`mobile-apps-tabs-menu-${tab}`)).first()).toBeAttached();
  if (tab === 'apple') expect(new URL(page.url()).searchParams.get('tab') ?? 'apple').toBe('apple');
  else expect(new URL(page.url()).searchParams.get('tab')).toBe(tab);
}

/** Press a tab, in the row or under More (phones) */
async function pressTab(page: Page, tab: (typeof TABS)[number]) {
  const inRow = page.getByTestId(`mobile-apps-tab-${tab}`);
  if (await inRow.isVisible()) await inRow.click();
  else {
    await page.getByTestId('mobile-apps-tabs-more').click();
    await page.getByTestId(`mobile-apps-tabs-menu-${tab}`).click();
  }
  await expectTab(page, tab);
}

for (const locale of ['en', 'ar'] as const) {
  test.describe(`mobile apps tabs (${locale})`, () => {
    test.beforeEach(async ({ page }) => {
      await setPreferences(page, { locale });
    });

    test(`MAT-01 ${locale}: every tab opens from its link; Back, Forward and reload keep the tab`, async ({ page }) => {
      for (const tab of TABS) {
        await page.goto(`/mobile-apps?tab=${tab}`);
        await expectTab(page, tab);
      }
      await page.goto('/mobile-apps');
      await expect(page.getByTestId('mobile-apps-tabs')).not.toHaveAttribute('data-measuring', /.*/);
      await expectTab(page, 'apple');
      await pressTab(page, 'android');
      await pressTab(page, 'files');
      await page.goBack();
      await expectTab(page, 'android');
      await page.goBack();
      await expectTab(page, 'apple');
      await page.goForward();
      await expectTab(page, 'android');
      await page.reload();
      await expectTab(page, 'android');
      await expect(page.getByTestId('mobile-apps-package-list')).toBeVisible();
    });

    test(`MAT-02 ${locale}: a related-settings link opens the tab holding its section`, async ({ page }) => {
      // The link Related settings on the Apple tab gives "Require a proof" (settingHref)
      await page.goto('/mobile-apps');
      const link = page.getByTestId('related-settings-mobile-apps-apple').locator('a[href*="focus=mobile-apps-enforce"]');
      await expect(link).toHaveAttribute('href', /tab=attestation/);
      await link.click();
      await expectTab(page, 'attestation');
      await expect(page.locator('#mobile-apps-enforce')).toBeInViewport();
      // An older link with only the anchor still lands on the right tab
      await page.goto('/mobile-apps?focus=mobile-apps-android#mobile-apps-android');
      await expect(page.getByTestId('mobile-apps-panel')).toHaveAttribute('data-tab', 'android');
      await expect(page.locator('#mobile-apps-android')).toBeVisible();
    });

    test(`MAT-03 ${locale}: edits survive switching tabs; a blocked save jumps to the problem`, async ({ page }) => {
      await page.goto('/mobile-apps');
      await expect(page.getByTestId('mobile-apps-tabs')).not.toHaveAttribute('data-measuring', /.*/);
      const team = page.getByTestId('mobile-apps-team-id');
      const before = await team.inputValue();
      await team.fill('ABC');
      await expect(page.getByTestId('mobile-apps-unsaved-apple')).toBeVisible();
      await pressTab(page, 'attestation');
      const clients = page.getByTestId('mobile-apps-enforce-clients');
      await clients.fill(`${await clients.inputValue()}\ne2e-client`);
      await pressTab(page, 'files');
      await page.getByTestId('mobile-apps-save').click();
      // Opened on the tab with the problem, its field marked and focused, the tab marked
      await expectTab(page, 'apple');
      await expect(team).toHaveValue('ABC');
      await expect(team).toHaveAttribute('aria-invalid', 'true');
      await expect(team).toBeFocused();
      await expect(page.getByTestId('mobile-apps-problem-apple')).toBeVisible();
      await expect(page.getByTestId('mobile-apps-save-error')).toBeVisible();
      // The other edited tab keeps its mark: in the row, or on More when it does not fit (phones)
      if (await page.getByTestId('mobile-apps-tab-attestation').isVisible()) await expect(page.getByTestId('mobile-apps-unsaved-attestation')).toBeVisible();
      else await expect(page.getByTestId('mobile-apps-unsaved-more')).toBeVisible();
      // Nothing was saved: Discard puts the saved value back and the marks go
      await page.getByRole('button', { name: locale === 'ar' ? 'تجاهل التغييرات' : 'Discard changes' }).click();
      await expect(team).toHaveValue(before);
      await expect(page.getByTestId('mobile-apps-problem-apple')).toHaveCount(0);
      await expect(page.getByTestId('mobile-apps-unsaved-apple')).toHaveCount(0);
      await expect(page.locator('[data-testid^="mobile-apps-unsaved-"]')).toHaveCount(0);
    });

    test(`MAT-04 ${locale}: published files wrap inside their boxes, each with Served beside its path`, async ({ page }) => {
      await page.goto('/mobile-apps');
      await expect(page.getByTestId('mobile-apps-tabs')).not.toHaveAttribute('data-measuring', /.*/);
      // Values that fill every file (the previews follow the draft; nothing is saved)
      await page.getByTestId('mobile-apps-team-id').fill('K7Q2M9XW4D');
      await pressTab(page, 'android');
      const fingerprint = (seed: number) => Array.from({ length: 32 }, (_, i) => ((i * 7 + seed) % 256).toString(16).padStart(2, '0').toUpperCase()).join(':');
      await page.getByTestId('mobile-apps-fingerprints-0').fill(`${fingerprint(3)}\n${fingerprint(91)}`);
      // The list grows with its lines, every line shown, and never widens the page
      const fingerprints = page.getByTestId('mobile-apps-fingerprints-0');
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      expect(await fingerprints.evaluate((el) => el.getBoundingClientRect().right <= document.documentElement.clientWidth + 1 && el.getBoundingClientRect().left >= -1)).toBe(true);
      await pressTab(page, 'files');
      for (const id of ['preview-aasa', 'preview-assetlinks', 'preview-short-aasa', 'preview-short-assetlinks']) {
        const block = page.getByTestId(`mobile-apps-${id}`);
        await expect(block).toBeVisible();
        // A fingerprint or URL longer than the box wraps inside it: nothing is cut at the edge
        expect(await block.evaluate((el) => el.scrollWidth - el.clientWidth), id).toBeLessThanOrEqual(1);
      }
      // Served sits beside its path on every row, never under it
      for (const id of ['files-aasa-status', 'files-assetlinks-status', 'short-aasa-status', 'short-assetlinks-status']) {
        const badge = await page.getByTestId(`mobile-apps-${id}`).boundingBox();
        const path = await page.getByTestId(`mobile-apps-${id}-path`).boundingBox();
        expect(badge && path, id).toBeTruthy();
        expect(Math.abs(badge!.y - path!.y), id).toBeLessThan(12);
      }
      // The page itself never scrolls sideways
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      await page.getByRole('button', { name: locale === 'ar' ? 'تجاهل التغييرات' : 'Discard changes' }).click();
      await expect(page.locator('[data-testid^="mobile-apps-unsaved-"]')).toHaveCount(0);
    });
  });
}
