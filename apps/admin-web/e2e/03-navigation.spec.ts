import { accounts } from './support/env';
import { test, expect } from './support/fixtures';
import { accountControl, horizontalOverflow, openMainNav, setPreferences } from './support/ui';

const PAGES = [
  { path: '/dashboard', nav: 'Dashboard', heading: 'Admin Dashboard' },
  { path: '/moderation', nav: 'Moderation', heading: 'Moderation Queue' },
  { path: '/translations', nav: 'Translations', heading: 'Translation Management' },
  // Each subject is one sidebar entry that opens its area's first tab (Indices is a tab of Operations now)
  { path: '/analytics', nav: 'Analytics', heading: 'Analytics' },
  { path: '/media', nav: 'Media pipeline', heading: 'Media pipeline' },
  { path: '/operations', nav: 'Operations', heading: 'Operations' },
];

test.describe('navigation', () => {
  test('NAV-01 main nav reaches every section and marks the current page', async ({ page }) => {
    await page.goto('/dashboard');
    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    for (const target of PAGES) {
      // Phones: the sidebar is a drawer that closes on every page change
      await openMainNav(page);
      await nav.getByRole('link', { name: target.nav, exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`${target.path}$`));
      await expect(page.getByRole('heading', { level: 1, name: target.heading })).toBeVisible();
      await openMainNav(page);
      await expect(nav.getByRole('link', { name: target.nav, exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
    }
  });

  test('NAV-02 brand link returns to the dashboard', async ({ page }) => {
    await page.goto('/translations');
    // Since the unified header the logo lockup is in the top bar at every width; a deployed build
    // before it has it at the top of the sidebar (behind the phone drawer)
    const headerBrand = page.locator('header .aun-brand');
    if (await headerBrand.isVisible().catch(() => false)) await headerBrand.click();
    else {
      await openMainNav(page);
      await page.getByRole('link', { name: /Al Ummah Now\s*Admin/ }).click();
    }
    await expect(page).toHaveURL(/\/dashboard$/);
  });

  test('NAV-03 report detail keeps Moderation highlighted', async ({ page, makeReport }) => {
    const report = await makeReport({ label: 'nav' });
    await page.goto(`/moderation/reports/${report.id}`);
    const nav = await openMainNav(page);
    await expect(nav.getByRole('link', { name: 'Moderation', exact: true })).toHaveAttribute('aria-current', 'page');
  });

  test('NAV-04 the nav shows the signed-in account and fits narrow ones', async ({ page, isMobile }) => {
    await page.goto('/dashboard');
    const trigger = page.getByTestId('account-menu-trigger');
    if (await page.getByTestId('logout-button').isVisible().catch(() => false)) {
      // Deployed build before the shared nav: the email beside a separate "Log out"
      if (isMobile) await expect(page.getByTestId('user-email')).toBeHidden();
      else await expect(page.getByTestId('user-email')).toHaveText(accounts.admin.email);
    } else {
      // Shared nav (docs/design/NAV.md): avatar + name (the email only without one); the name
      // hides on phones and stays the button's accessible name
      await expect(trigger).toBeVisible();
      await expect(page.getByTestId('user-email')).toHaveCount(0);
      await expect(trigger).toHaveAccessibleName(/^(Accounts|الحسابات): .+/);
      await trigger.click();
      const menu = page.getByTestId('account-menu');
      // The one sign-out entry is in the menu (visible only: this test ends no session)
      await expect(menu.getByRole('menuitem', { name: /^Sign out$/ })).toBeVisible();
      // The other apps, never this one
      await expect(menu.getByTestId('account-menu-apps').locator('[data-app="admin"]')).toHaveCount(0);
    }
    await expect(await accountControl(page)).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
  });

  test('NAV-05 unknown routes render the localized 404 page', async ({ page }) => {
    const response = await page.goto('/this-page-does-not-exist');
    expect(response?.status()).toBe(404);
    await expect(page.getByTestId('not-found')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
    await page.getByRole('link', { name: 'Go to Dashboard' }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
  });

  test('NAV-06 browser back/forward work across sections', async ({ page }) => {
    await page.goto('/dashboard');
    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    await openMainNav(page);
    await nav.getByRole('link', { name: 'Moderation', exact: true }).click();
    await expect(page).toHaveURL(/\/moderation$/);
    await openMainNav(page);
    await nav.getByRole('link', { name: 'Translations', exact: true }).click();
    await expect(page).toHaveURL(/\/translations$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/moderation$/);
    await page.goForward();
    await expect(page).toHaveURL(/\/translations$/);
  });

  for (const locale of ['en', 'ar'] as const) {
    test(`NAV-07 the header is the shared bar: full width over the sidebar, one line, one typeface (${locale})`, async ({ page, isMobile }) => {
      await setPreferences(page, { locale });
      await page.goto('/dashboard');
      const header = page.locator('header.aun-header');
      await expect(header.locator('.aun-brand')).toBeVisible();
      const bar = await header.evaluate((h) => {
        const rtl = getComputedStyle(h).direction === 'rtl';
        const box = h.getBoundingClientRect();
        // the first control on screen (the drawer's menu button on phones, else the brand), from the inline start
        const first = [...h.children].find((e) => e.getBoundingClientRect().width > 0)!.getBoundingClientRect();
        const menu = h.querySelector('[data-testid="nav-open"]')!;
        return {
          x: box.x,
          width: box.width,
          height: box.height,
          viewport: document.documentElement.clientWidth,
          edge: rtl ? document.documentElement.clientWidth - first.right : first.left,
          font: getComputedStyle(h).fontFamily,
          menu: [menu.className, menu.getAttribute('aria-label')],
        };
      });
      expect(bar.x).toBe(0);
      expect(bar.width).toBe(bar.viewport);
      expect(bar.edge).toBeLessThanOrEqual(16);
      // exactly 64px (56px below 640px) with its border: no second row
      expect(bar.height).toBe(bar.viewport < 640 ? 56 : 64);
      expect(bar.font).toMatch(locale === 'ar' ? /^["']?Noto Naskh Arabic/ : /^system-ui/);
      // the videos site's drawer toggle: the contract's menu button, named Menu / القائمة
      expect(bar.menu[0]).toContain('aun-icon-btn aun-menu-btn');
      expect(bar.menu[1]).toBe(locale === 'ar' ? 'القائمة' : 'Menu');
      if (!isMobile) await expect(page.getByTestId('admin-sidebar')).toHaveCSS('position', 'sticky');
    });
  }
});
