import { test, expect } from './fixtures';
import { AUTH_STATE, ANONYMOUS_STATE, readAccount, readSession } from './test-utils/auth-state';
import { webAuthConfig } from './test-utils/session-login';
import { closeSideDrawer, expectSideDrawerClosed, isPhoneLayout, menuTrigger, openAccountMenu, openSideDrawer, showMenuView } from './test-utils/navigation';

/**
 * Unified Navigation (header account menu + side drawer)
 *
 * Every describe pins its auth state so the suite behaves the same in each
 * Playwright project. Channel switching and multi-account flows live in
 * 09-channel-switching and 11-account-switching.
 */

test.describe('Unified Navigation - anonymous', () => {
  test.use({ storageState: ANONYMOUS_STATE });

  test('signed out, the account control is the solid Sign in (no account menu)', async ({ page }) => {
    await page.goto('/en');
    const signIn = page.getByRole('banner').getByTestId('header-sign-in');
    await expect(signIn).toBeVisible();
    await expect(signIn).toHaveText('Sign in');
    await expect(signIn).toHaveClass(/\baun-signin\b/);
    await expect(page.getByTestId('nav-menu-trigger')).toHaveCount(0);
    await expect(page.getByRole('menu')).toHaveCount(0);
  });

  test('Sign in takes the visitor to the auth server', async ({ page }) => {
    await page.goto('/en');
    const signIn = page.getByRole('banner').getByTestId('header-sign-in');
    await expect(signIn).toBeVisible();
    // Nothing covers it, whatever stacking context the theme wraps the page in
    const covering = await signIn.evaluate((button) => {
      const r = button.getBoundingClientRect();
      const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return top && button.contains(top) ? null : top?.getAttribute('data-testid') || top?.tagName || 'nothing';
    });
    expect(covering, 'the element on top of Sign in').toBeNull();

    await signIn.click();
    const authOrigin = new URL(webAuthConfig().openAuthUrl).origin;
    await expect.poll(() => new URL(page.url()).origin, { timeout: 30_000 }).toBe(authOrigin);
  });

  test('Arabic header is RTL with the Arabic Sign in', async ({ page }) => {
    await page.goto('/ar');
    const banner = page.getByRole('banner');
    await expect(banner).toHaveCSS('direction', 'rtl');
    await expect(banner.getByTestId('header-sign-in')).toHaveText('تسجيل الدخول');
  });
});

test.describe('Unified Navigation - English (LTR)', () => {
  test.use({ storageState: AUTH_STATE.single });

  test.beforeEach(async ({ page }) => {
    await page.goto('/en');
  });

  test('shows the signed-in user in the active context card', async ({ page }) => {
    const { email } = readAccount('single');
    const menu = await openAccountMenu(page);

    await showMenuView(menu, 'main');
    const context = menu.getByTestId('nav-active-context');
    await expect(context).toBeVisible();
    await expect(context).toContainText(email);
  });

  test('shows the active channel and links to it', async ({ page }) => {
    const { channels } = readAccount('single');
    const menu = await openAccountMenu(page);

    await showMenuView(menu, 'main');
    const active = menu.getByTestId('nav-active-channel');
    await expect(active).toBeVisible();
    await expect(active).toContainText(channels[0].name!);
    await expect(active).toHaveAttribute('href', `/en/channels/${channels[0].id}`);
  });

  test('lists navigation links for a channel owner', async ({ page }) => {
    const menu = await openAccountMenu(page);

    // My videos, Scheduled and Analytics are one Studio entry (the creator home)
    for (const href of ['/en/studio', '/en/settings']) {
      await showMenuView(menu, 'main');
      await expect(menu.locator(`a[role="menuitem"][href="${href}"]`)).toBeVisible();
    }
    await expect(menu.getByRole('menuitem', { name: 'Studio', exact: true })).toBeVisible();
  });

  test('navigates to the profile page from the context card', async ({ page }) => {
    const menu = await openAccountMenu(page);
    await showMenuView(menu, 'main');
    await menu.getByTestId('nav-profile-link').click();

    await expect(page).toHaveURL(/\/en\/profile$/);
    await expect(menu).toBeHidden();
  });

  test('navigates to Studio', async ({ page }) => {
    const menu = await openAccountMenu(page);
    await showMenuView(menu, 'main');
    await menu.locator('a[role="menuitem"][href="/en/studio"]').click();

    await expect(page).toHaveURL(/\/en\/studio\/[^/]+\/dashboard$/);
  });

  test('lists the account with its channel and the main-channel crown', async ({ page }) => {
    const { channels } = readAccount('single');
    const menu = await openAccountMenu(page);

    // The current account is the top of the menu (docs/design/NAV.md); with one account there is no
    // "More accounts" list and no submenu
    await expect(menu.getByTestId('nav-switch-account')).toHaveCount(0);
    await expect(menu.getByTestId('nav-more-accounts')).toHaveCount(0);
    await showMenuView(menu, 'account');
    await expect(menu.getByTestId('nav-account')).toHaveCount(1);
    await showMenuView(menu, 'account');
    await expect(menu.getByTestId('nav-account')).toHaveAttribute('data-active', 'true');

    await showMenuView(menu, 'channel');
    const option = menu.getByTestId('nav-channel-option');
    await expect(option).toHaveCount(1);
    await expect(option).toHaveAttribute('data-channel-id', channels[0].id);
    await expect(option).toHaveAttribute('aria-checked', 'true');
    await expect(option.locator('svg.lucide-crown')).toBeVisible();
    await showMenuView(menu, 'channel');
    await expect(menu.getByTestId('nav-channel-option-none')).toHaveAttribute('aria-checked', 'false');
  });

  test('opens and cancels the channel creation form', async ({ page }) => {
    const menu = await openAccountMenu(page);
    await showMenuView(menu, 'channel');
    await menu.getByTestId('nav-create-channel').click();

    const input = menu.getByPlaceholder('Enter channel name');
    await expect(menu.getByText('Channel name', { exact: true })).toBeVisible();
    await expect(input).toBeFocused();
    await expect(menu.getByRole('button', { name: 'Create', exact: true })).toBeDisabled();

    await input.fill('Typed name');
    await expect(menu.getByRole('button', { name: 'Create', exact: true })).toBeEnabled();

    await menu.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(input).toBeHidden();
    await showMenuView(menu, 'channel');
    await expect(menu.getByTestId('nav-create-channel')).toBeVisible();
  });

  test('offers Add Account and Sign Out', async ({ page }) => {
    const menu = await openAccountMenu(page);

    await showMenuView(menu, 'main');
    await expect(menu.getByTestId('nav-add-account')).toHaveText(/Sign in to another account/);
    await showMenuView(menu, 'main');
    await expect(menu.getByTestId('nav-sign-out')).toHaveText(/Sign out/);
    // Single account: no "sign out of all"
    await showMenuView(menu, 'main');
    await expect(menu.getByRole('menuitem', { name: /Sign out of all accounts/ })).toHaveCount(0);
  });

  test('menu closes on Escape and on backdrop click', async ({ page }) => {
    const menu = await openAccountMenu(page);

    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(menuTrigger(page)).toHaveAttribute('aria-expanded', 'false');

    await openAccountMenu(page);
    // The backdrop covers the page; click away from the menu
    await page.mouse.click(5, page.viewportSize()!.height - 5);
    await expect(menu).toBeHidden();
  });

  test('is keyboard accessible', async ({ page }) => {
    const trigger = menuTrigger(page);
    await trigger.focus();
    await page.keyboard.press('Enter');

    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  });
});

test.describe('Unified Navigation - no channels', () => {
  test.use({ storageState: AUTH_STATE.none });

  test('shows "No active channel" and hides channel-only links', async ({ page }) => {
    await page.goto('/en');
    const menu = await openAccountMenu(page);

    await showMenuView(menu, 'main');
    await expect(menu.getByTestId('nav-no-active-channel')).toBeVisible();
    await showMenuView(menu, 'channel');
    await expect(menu.getByTestId('nav-channel-option')).toHaveCount(0);
    await showMenuView(menu, 'channel');
    await expect(menu.getByTestId('nav-channel-option-none')).toHaveAttribute('aria-checked', 'true');
    await showMenuView(menu, 'main');
    await expect(menu.locator('a[role="menuitem"][href="/en/settings"]')).toBeVisible();
    await showMenuView(menu, 'main');
    await expect(menu.locator('a[role="menuitem"][href="/en/studio"]')).toHaveCount(0);
  });
});

test.describe('Unified Navigation - Arabic (RTL)', () => {
  test.use({ storageState: AUTH_STATE.single });

  test.beforeEach(async ({ page }) => {
    await page.goto('/ar');
  });

  test('menu is RTL and shows the context card', async ({ page }) => {
    const { email } = readAccount('single');
    const menu = await openAccountMenu(page);

    await expect(menu).toHaveCSS('direction', 'rtl');
    await showMenuView(menu, 'main');
    await expect(menu.getByTestId('nav-active-context')).toContainText(email);
  });

  test('shows Arabic navigation links', async ({ page }) => {
    const menu = await openAccountMenu(page);

    await expect(menu.getByTestId('nav-switch-channel')).toHaveText('تبديل القناة');
    await expect(menu.getByTestId('nav-add-account')).toHaveText('تسجيل الدخول بحساب آخر');
    await expect(menu.getByRole('menuitem', { name: 'الاستوديو' })).toHaveAttribute('href', '/ar/studio');
    await showMenuView(menu, 'main');
    await expect(menu.locator('a[role="menuitem"][href="/ar/settings"]')).toBeVisible();
  });

  test('shows Arabic Add Account and Sign Out', async ({ page }) => {
    const menu = await openAccountMenu(page);

    await showMenuView(menu, 'main');
    await expect(menu.getByTestId('nav-add-account')).toHaveText(/تسجيل الدخول بحساب آخر/);
    await showMenuView(menu, 'main');
    await expect(menu.getByTestId('nav-sign-out')).toHaveText(/تسجيل الخروج/);
  });

  test('closes on Escape', async ({ page }) => {
    const menu = await openAccountMenu(page);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  });

  test('links the active channel to the Arabic channel page', async ({ page }) => {
    const { channels } = readAccount('single');
    const menu = await openAccountMenu(page);

    await showMenuView(menu, 'main');
    await expect(menu.getByTestId('nav-active-channel')).toHaveAttribute('href', `/ar/channels/${channels[0].id}`);
  });
});

test.describe('Header - language and light/dark; drawer links', () => {
  test.use({ storageState: ANONYMOUS_STATE });

  test('toggles dark mode from the header', async ({ page }) => {
    await page.goto('/en');
    const html = page.locator('html');
    const toggle = page.getByRole('banner').getByTestId('theme-toggle');
    const wasDark = ((await html.getAttribute('class')) || '').includes('dark');
    await toggle.click();
    // The button is named for what it does next
    if (wasDark) {
      await expect(html).not.toHaveClass(/\bdark\b/);
      await expect(toggle).toHaveAccessibleName('Switch to dark mode');
    } else {
      await expect(html).toHaveClass(/\bdark\b/);
      await expect(toggle).toHaveAccessibleName('Switch to light mode');
    }
  });

  test('switches English to Arabic from the header', async ({ page }) => {
    await page.goto('/en');
    const toggle = page.getByRole('banner').getByTestId('language-toggle');
    // The other language's own name; the name starts with the action (WCAG 2.5.3)
    await expect(toggle).toHaveText('Switch to Arabic: العربية');
    await expect(toggle).toHaveAccessibleName('Switch to Arabic: العربية');
    await toggle.click();

    await expect(page).toHaveURL(/\/ar\/?$/);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
  });

  test('switches Arabic to English from the header', async ({ page }) => {
    await page.goto('/ar');
    const toggle = page.getByRole('banner').getByTestId('language-toggle');
    await expect(toggle).toHaveAccessibleName('التبديل إلى الإنجليزية: English');
    await toggle.click();

    await expect(page).toHaveURL(/\/en\/?$/);
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  });

  test('drawer lists the main links and closes', async ({ page }) => {
    await page.goto('/en');
    const drawer = await openSideDrawer(page);

    // Home is in the tab bar below 1024px, and the drawer leaves out what the bar has
    const main = (page.viewportSize()?.width ?? 1280) < 1024 ? page.locator('nav.tabbar') : drawer;
    await expect(main.getByRole('link', { name: 'Home' })).toHaveAttribute('href', /^\/en\/?$/);
    await expect(drawer.getByRole('link', { name: 'Explore' })).toHaveAttribute('href', '/en/explore');
    // Upload lives in the top bar (the tab bar on phones), never in the drawer; so do language and light/dark
    await expect(drawer.getByRole('link', { name: /Upload/ })).toHaveCount(0);
    await expect(drawer.getByTestId('theme-toggle')).toHaveCount(0);
    await expect(drawer.getByTestId('language-toggle')).toHaveCount(0);

    await closeSideDrawer(page);
  });
});

test.describe('Side drawer - channel owner', () => {
  test.use({ storageState: AUTH_STATE.single });

  test('Upload is in the top bar (the tab bar on phones), not in the drawer', async ({ page }) => {
    await page.goto('/en');
    const drawer = await openSideDrawer(page);
    await expect(drawer.getByRole('link', { name: /Upload/ })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expectSideDrawerClosed(page);
    const upload = isPhoneLayout(page) ? page.getByTestId('tab-upload') : page.getByRole('banner').getByTestId('header-upload');
    await expect(upload).toBeVisible();
    // Upload opens on the active channel (the upload page's picker reads ?channel=)
    const { activeChannelId } = readSession('single');
    expect(activeChannelId, 'single user has an active channel').toBeTruthy();
    await expect(upload).toHaveAttribute('href', `/en/upload?channel=${encodeURIComponent(activeChannelId!)}`);
    await expect(upload).toHaveAttribute('data-state', 'ready');
  });
});
