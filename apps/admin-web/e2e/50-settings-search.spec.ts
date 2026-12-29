/**
 * The admin search finds every setting and takes you to it (AUN-960): from another page, on the page itself, twice in
 * a row, by the link alone, in a dialog, and in Arabic. The setting is in view under the sticky header, highlighted,
 * and its control has the keyboard. It changes nothing, so it needs no shared state.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { storageStatePath } from './support/env';
import { expectDirection, setPreferences, waitForHydration } from './support/ui';

test.use({ storageState: storageStatePath('superadmin') });

const setting = (page: Page, id: string) => page.locator(`[data-setting="${id}"]`);

async function search(page: Page, text: string) {
  await waitForHydration(page.getByTestId('command-open'));
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByTestId('command-input')).toBeFocused();
  await page.getByTestId('command-input').fill(text);
}

async function expectLanded(page: Page, id: string) {
  const field = setting(page, id);
  await expect(field).toHaveAttribute('data-setting-highlight', 'true');
  await expect.poll(() => field.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await expect(field).toBeInViewport({ ratio: 1 });
  const clear = await field.evaluate((el) => {
    const header = document.querySelector('.shell-header');
    return el.closest('[role="dialog"], dialog') !== null || !header || el.getBoundingClientRect().top >= header.getBoundingClientRect().bottom;
  });
  expect(clear, 'the setting is under the sticky header').toBe(true);
}

test.describe('settings search', () => {
  test('SETSEARCH-01 from another page, on the same page, twice in a row and by its link', async ({ page }) => {
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await page.goto('/dashboard');
    await search(page, 'errors page keeps');
    const first = page.getByTestId('command-option').first();
    await expect(first).toHaveAttribute('data-option', 'setting');
    await expect(first).toContainText('Platform settings › Retention');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/platform-settings\/retention\?focus=retention\.errors#retention$/);
    await expectLanded(page, 'retention.errors');

    // The same setting again, after the highlight has gone and the focus has moved
    await expect(setting(page, 'retention.errors')).not.toHaveAttribute('data-setting-highlight', 'true');
    await search(page, 'errors page keeps');
    await page.keyboard.press('Enter');
    await expectLanded(page, 'retention.errors');

    // Another setting of the page that is open
    await search(page, 'trash');
    await page.locator('[data-testid="command-option"][data-option="setting"]', { hasText: 'Deleted items can be restored' }).click();
    await expectLanded(page, 'retention.restore');

    // The address alone, as a copied link
    await page.goto('/captions-settings/transcription?focus=caption-transcription.maxVideoMinutes#caption-transcription');
    await expectLanded(page, 'caption-transcription.maxVideoMinutes');
  });

  test('SETSEARCH-02 a limit in a tier’s dialog, and a feature’s row', async ({ page }) => {
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await page.goto('/dashboard');
    await search(page, 'upload size');
    await page.locator('[data-testid="command-option"][data-option="setting"]', { hasText: 'Largest file' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expectLanded(page, 'tiers-limits.maxFileMb');

    await page.goto('/features?focus=liveChat#features-catalog');
    const row = page.locator('#liveChat');
    await expect(row).toHaveAttribute('data-setting-highlight', 'true');
    await expect.poll(() => row.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  });

  test('SETSEARCH-03 in Arabic, on a phone, one tap from the page', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await setPreferences(page, { locale: 'ar', theme: 'dark' });
    await page.goto('/dashboard');
    await expectDirection(page, 'ar');
    const open = page.getByRole('button', { name: 'بحث', exact: true });
    await waitForHydration(open);
    await open.click();
    await page.getByTestId('command-input').fill('استعاده العناصر');
    const first = page.locator('[data-testid="command-option"][data-option="setting"]').first();
    await expect(first).toContainText('إعدادات المنصة');
    await first.click();
    await expect(page).toHaveURL(/focus=retention\.restore#retention$/);
    await expectLanded(page, 'retention.restore');
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(sideways).toBeLessThanOrEqual(0);
  });

  test('SETSEARCH-04 nothing matches', async ({ page }) => {
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await page.goto('/dashboard');
    await search(page, 'zzqqzz');
    await expect(page.getByTestId('command-empty')).toHaveText('Nothing matches “zzqqzz”.');
  });
});
