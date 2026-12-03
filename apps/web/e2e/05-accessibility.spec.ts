import { test, expect } from './fixtures';
import type { Locator } from '@playwright/test';
import { ANONYMOUS_STATE, AUTH_STATE } from './test-utils/auth-state';
import { menuTrigger } from './test-utils/navigation';
import { ownPublicVideos } from './test-utils/own-public-video';

// One worker runs this file's tests in order, so its own data (beforeAll) is made once
test.describe.configure({ mode: 'default' });

/** This file's own public video, so the home grid has a card of ours (no seed, no other run's uploads) */
const own = ownPublicVideos(test, 'a11y');


/**
 * Accessibility E2E Tests (WCAG basics)
 */

/** True if the form control has a programmatic label (not just a placeholder) */
async function hasLabel(control: Locator): Promise<boolean> {
  return control.evaluate((el: HTMLInputElement) =>
    (el.labels?.length ?? 0) > 0 || el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby'),
  );
}

test.describe('Accessibility - Semantic HTML', () => {
  test.use({ storageState: ANONYMOUS_STATE });

  test('homepage has a single h1 and landmarks', async ({ page }) => {
    await page.goto('/en/');

    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page.getByRole('banner')).toBeVisible();
    await expect(page.getByRole('main')).toBeVisible();
  });

  test('html has lang and dir for the locale', async ({ page }) => {
    await page.goto('/en/');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');

    await page.goto('/ar/');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  });

  test('images have alt text', async ({ page }) => {
    await page.goto('/en/');
    await own.showCard(page);

    await page.waitForLoadState('networkidle').catch(() => undefined);
    // One pass over the images present now: the feed re-renders cards while it
    // loads, so element handles taken one by one go stale
    const images = page.locator('img');
    expect(await images.count()).toBeGreaterThan(0);
    const withoutAlt = await images.evaluateAll((els) => els.filter((el) => !el.hasAttribute('alt')).map((el) => el.outerHTML.slice(0, 200)));
    expect(withoutAlt).toEqual([]);
  });

  test('icon-only header buttons have accessible names', async ({ page }) => {
    await page.goto('/en/');
    const header = page.getByRole('banner');
    await expect(header.getByRole('button').first()).toBeVisible();

    for (const button of await header.getByRole('button').all()) {
      const name = await button.evaluate((el) => (el.getAttribute('aria-label') || el.textContent || '').trim());
      expect(name, await button.evaluate((el) => el.outerHTML.slice(0, 200))).not.toBe('');
    }
  });
});

test.describe('Accessibility - Keyboard Navigation', () => {
  test.use({ storageState: ANONYMOUS_STATE });

  test('Tab moves focus to an interactive element', async ({ page, browserName }) => {
    // WebKit only tabs to form controls unless "Tab highlights each item" is on
    test.skip(browserName === 'webkit', 'Safari skips links/buttons on Tab by default');
    await page.goto('/en/');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

    await page.keyboard.press('Tab');
    const tag = await page.evaluate(() => document.activeElement?.tagName);
    expect(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA']).toContain(tag);
  });

  test('video cards are keyboard-focusable links', async ({ page }) => {
    await page.goto('/en/');
    const card = await own.showCard(page);
    await expect(card).toBeVisible();

    // Retried: the grid can re-render (client data load, other runs adding
    // videos) between focus and Enter, so the href is re-read on every attempt
    await expect(async () => {
      if (!/\/en\/video\/[\w-]+$/.test(page.url())) {
        const href = await card.getAttribute('href');
        await card.focus();
        await expect(card).toBeFocused({ timeout: 3000 });
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL(new RegExp(`${href!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), { timeout: 5000 });
      }
    }).toPass({ timeout: 60000 });
  });

  // The account menu exists signed in (signed out the header shows the solid Sign in)
  test('header Sign in is keyboard reachable', async ({ page }) => {
    await page.goto('/en/');
    const signIn = page.getByTestId('header-sign-in');
    await signIn.focus();
    await expect(signIn).toBeFocused();
    await expect(signIn).toHaveAttribute('type', 'submit');
    await expect(signIn).toHaveAccessibleName('Sign in');
  });

  test.describe('signed in', () => {
    test.use({ storageState: AUTH_STATE.single });

    test('header menu button is keyboard operable', async ({ page, isMobile }) => {
      test.skip(isMobile, 'Mobile uses the navigation drawer (covered in 08-unified-navigation)');
      await page.goto('/en/');
      const trigger = menuTrigger(page);

      await trigger.focus();
      await expect(trigger).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('menu')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menu')).toBeHidden();
    });
  });
});

test.describe('Accessibility - Color Contrast', () => {
  test.use({ storageState: ANONYMOUS_STATE });

  test('body text is not transparent or same-colored as the background', async ({ page }) => {
    await page.goto('/en/');
    const heading = page.getByRole('heading', { level: 1 });
    await expect(heading).toBeVisible();

    const { color, background } = await heading.evaluate((el) => {
      let node: HTMLElement | null = el as HTMLElement;
      let bg = 'rgba(0, 0, 0, 0)';
      while (node && (bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent')) {
        bg = getComputedStyle(node).backgroundColor;
        node = node.parentElement;
      }
      return { color: getComputedStyle(el).color, background: bg };
    });
    expect(color).not.toBe('rgba(0, 0, 0, 0)');
    expect(color).not.toBe(background);
  });
});

test.describe('Accessibility - Forms', () => {
  test.use({ storageState: AUTH_STATE.single });

  test('profile edit form controls have labels', async ({ page }) => {
    await page.goto('/en/profile/edit');
    const header = page.getByTestId('profile-header');
    // The names and bio are edited in place in the profile header: each field's input, opened one at a time
    for (const field of ['profile-first-name', 'profile-last-name', 'profile-display-name', 'profile-bio']) {
      const pencil = page.getByTestId(`${field}-edit`);
      await expect(pencil).toBeVisible();
      expect(await hasLabel(pencil), `${field} pencil`).toBe(true);
      await pencil.click();
      const input = page.getByTestId(`${field}-input`);
      await expect(input).toBeFocused();
      expect(await hasLabel(input), await input.evaluate((el) => el.outerHTML.slice(0, 200))).toBe(true);
      await input.press('Escape');
      await expect(input).toHaveCount(0);
    }
    // Every other control in the header (Change photo and banner, the switches) is named. The file
    // inputs are left out: hidden from assistive tech, they are reached through Change.
    for (const control of await header.locator('input:visible:not([type="file"]), textarea:visible, button:visible, [role="button"]:visible, [role="radio"]:visible, [role="switch"]:visible').all()) {
      const named = await control.evaluate((el) => !!(el.textContent?.trim() || el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || (el as HTMLInputElement).labels?.length));
      expect(named, await control.evaluate((el) => el.outerHTML.slice(0, 200))).toBe(true);
    }
    // Themed dropdowns: the native <select> only carries the value; people (and assistive tech)
    // use the trigger button, which the label names
    const timezone = page.locator('#profile-timezone');
    await expect(timezone).toBeVisible();
    await expect(timezone).toHaveClass(/tsf-trigger/);
    expect(await hasLabel(timezone)).toBe(true);
    for (const native of await page.locator('select.tsf-native').all()) {
      await expect(native).toHaveAttribute('aria-hidden', 'true');
      await expect(native).toHaveAttribute('tabindex', '-1');
    }
  });

  test('labels focus their field when clicked', async ({ page }) => {
    await page.goto('/en/profile/edit');
    await page.locator('label[for="profile-timezone"]').click();
    await expect(page.locator('#profile-timezone')).toBeFocused();
  });
});

test.describe('Accessibility - RTL Support', () => {
  test.use({ storageState: ANONYMOUS_STATE });

  test('Arabic pages have the correct direction', async ({ page }) => {
    await page.goto('/ar/');

    await expect(page.getByRole('heading', { level: 1 })).toContainText('المرئيات');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.getByRole('main')).toHaveCSS('direction', 'rtl');
  });

  // The account menu exists signed in (signed out the header shows the solid Sign in)
  test.describe('signed in', () => {
    test.use({ storageState: AUTH_STATE.single });

    test('RTL header menu is keyboard operable', async ({ page, isMobile }) => {
      test.skip(isMobile, 'Mobile uses the navigation drawer (covered in 08-unified-navigation)');
      await page.goto('/ar/');
      const trigger = menuTrigger(page);

      await trigger.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('menu')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menu')).toBeHidden();
    });
  });
});
