import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { ANONYMOUS_STATE, AUTH_STATE } from './test-utils/auth-state';

/**
 * The page is on screen before its scripts are there: on a slow line or phone a button pressed in that
 * moment is answered as soon as they are (src/lib/forms/keep-click-before-hydration.ts), and a search is
 * answered by the browser itself. The scripts are held until the press was made. Phone width.
 */
test.use({ viewport: { width: 390, height: 800 } });

/** Opens the page without its scripts; returns what lets them through */
async function openWithoutScripts(page: Page, path: string): Promise<() => void> {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(/\/_next\/static\/.*\.js/, async (route) => {
    await held;
    await route.continue().catch(() => {}); // the page may be gone by then
  });
  await page.goto(path, { waitUntil: 'commit' });
  return release;
}

test.describe('a press before the page is ready: signed out', () => {
  test.use({ storageState: ANONYMOUS_STATE });

  test('EARLY-TAP More opens the menu', async ({ page }) => {
    const release = await openWithoutScripts(page, '/en');
    const more = page.getByTestId('nav-more-tab');
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    release();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
  });

  test('EARLY-TAP light/dark switches the page', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    const release = await openWithoutScripts(page, '/ar');
    await page.locator('[data-testid="theme-toggle"]:visible').click();
    await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);
    release();
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  });

  test('EARLY-TAP a category chip on home is chosen', async ({ page }) => {
    const release = await openWithoutScripts(page, '/en');
    const chip = page.getByTestId('home-chip-quran_recitation');
    await chip.click();
    await expect(chip).toHaveAttribute('aria-pressed', 'false');
    release();
    await expect(chip).toHaveAttribute('aria-pressed', 'true');
  });

  test('EARLY-TAP the cookie notice takes the answer', async ({ page, context }) => {
    await context.clearCookies({ name: 'aun_consent' });
    const release = await openWithoutScripts(page, '/en');
    const notice = page.getByTestId('consent-banner');
    // The notice says its buttons are not ready yet (aria-disabled): a finger presses them all the same
    await notice.getByRole('button', { name: 'Reject all' }).click({ force: true });
    await expect(notice).toBeVisible();
    release();
    await expect(notice).toBeHidden();
    expect((await context.cookies()).find((c) => c.name === 'aun_consent')?.value).toMatch(/^v1\.a0\.e0\.p0\./);
  });

  test('EARLY-TAP a search opens its results', async ({ page }) => {
    const release = await openWithoutScripts(page, '/en');
    await page.getByTestId('header-search-open').click();
    await page.getByTestId('header-search-input').fill('fiqh');
    await page.getByTestId('header-search-submit').click();
    await expect(page).toHaveURL(/\/en\/search\?q=fiqh$/);
    release();
    await expect(page.getByTestId('search-input')).toHaveValue('fiqh');
  });

  test('EARLY-TAP a report sent too early stays in the form, never in the address', async ({ page }) => {
    const release = await openWithoutScripts(page, '/en/report');
    const form = page.getByTestId('guest-report-form');
    const details = form.locator('textarea').first();
    await details.fill('Private words');
    await page.getByTestId('guest-report-submit').click();
    await expect(details).toHaveValue('Private words');
    expect(new URL(page.url()).search).toBe('');
    release();
    // Once the page is ready the same button works: the empty fields are named, the text is still there
    await expect(async () => {
      await page.getByTestId('guest-report-submit').click();
      await expect(page.getByTestId('guest-report-error-summary')).toBeVisible({ timeout: 1000 });
    }).toPass();
    await expect(details).toHaveValue('Private words');
    expect(new URL(page.url()).search).toBe('');
  });
});

test.describe('a press before the page is ready: signed in', () => {
  test.use({ storageState: AUTH_STATE.single });

  // The account menu is not here: until the page is ready its place holds a picture, not a button
  test('EARLY-TAP the notifications open', async ({ page }) => {
    const release = await openWithoutScripts(page, '/en');
    await page.locator('[data-testid="notification-bell"]:visible').click();
    await expect(page.getByTestId('notification-dropdown')).toBeHidden();
    release();
    await expect(page.getByTestId('notification-dropdown')).toBeVisible();
  });
});
