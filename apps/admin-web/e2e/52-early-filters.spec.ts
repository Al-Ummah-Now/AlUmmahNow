/**
 * A filter used while the page is still starting (React does not have it yet) is applied: the address, the chip
 * and the box or list agree.
 */
import { test, expect } from './support/fixtures';
import { openPressedAt } from './support/press-moment';
import { storageStatePath } from './support/env';

test.use({ storageState: storageStatePath('superadmin') });

test('EARLY-FILTER a box ticked early filters the videos', async ({ page }) => {
  test.setTimeout(120_000);
  const own = await openPressedAt(page, '/videos', 'before', 'noChannel');
  await expect(own).toHaveURL(/\/videos\?noChannel=1$/);
  await expect(own.locator('[data-testid="filter-chip"][data-filter="noChannel"]')).toBeVisible();
  await expect(own.locator('[data-testid="videos-filters"] input[name="noChannel"]')).toBeChecked();
  await own.close();
});

test('EARLY-FILTER a list pressed before the page is ready opens, and its choice filters the videos', async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(/\/_next\/static\/.*\.js/, async (route) => {
    await held;
    await route.continue().catch(() => {}); // the page may be gone by then
  });
  await page.goto('/videos', { waitUntil: 'commit' });
  const status = page.getByTestId('videos-filters-status');
  await status.click();
  await expect(status).toHaveAttribute('aria-expanded', 'false');
  release();
  await expect(status).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('option').nth(1).click();
  await expect(page).toHaveURL(/\/videos\?status=/);
  await expect(page.locator('[data-testid="filter-chip"][data-filter="status"]')).toBeVisible();
});
