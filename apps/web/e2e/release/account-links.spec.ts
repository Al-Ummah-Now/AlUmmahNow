/**
 * Release regression: Settings → Sign-in and security (Story 29.16), en and ar. Every link leads to a
 * page that exists in the sign-in account's own apps, in the language the person was reading: a
 * renamed section or address in the auth repo would otherwise show up only as a dead end.
 */
import { expect, type Page } from '@playwright/test';
import { test } from './builders';
import { target } from './targets';
import { gotoSettled, type Locale } from './web-session';

// Signs users up through the auth server: traces would hold the password and code
test.use({ trace: 'off' });

test.describe('Release: account links in Settings', () => {
  for (const locale of ['en', 'ar'] satisfies Locale[]) {
    test(`every link opens its page (${locale})`, async ({ page, ownData }) => {
      test.setTimeout(180000);
      const { email } = await ownData.createUser(page, `rel-acct-links-${locale}`, locale);
      await gotoSettled(page, `${target().web}/${locale}/settings`);
      const links = page.getByTestId('account-links');
      await expect(links).toBeVisible({ timeout: 30000 });

      const open = async (id: string, check: (opened: Page) => Promise<void>) => {
        const [opened] = await Promise.all([
          page.context().waitForEvent('page'),
          links.locator(`[data-account-link="${id}"] a`).click(),
        ]);
        await check(opened);
        await expect(opened.locator('html')).toHaveAttribute('lang', new RegExp(`^${locale}`));
        await opened.close();
      };

      await open('email', async (p) => {
        await expect(p.locator('#userEmail')).toContainText(email, { timeout: 30000 });
        expect(new URL(p.url()).origin).toBe(target().profile);
      });
      await open('passkeys', async (p) => {
        await expect(p.locator('#passkeys')).toBeVisible({ timeout: 30000 });
        expect(new URL(p.url()).hash).toBe('#passkeys');
      });
      await open('password', async (p) => {
        await expect(p.locator('input[name="email"]')).toBeVisible({ timeout: 30000 });
        expect(new URL(p.url()).pathname).toBe('/password/change');
      });
    });
  }

  test('the session list is this account\'s', async ({ page, ownData }) => {
    test.setTimeout(180000);
    await ownData.createUser(page, 'rel-acct-sessions', 'en');
    await gotoSettled(page, `${target().web}/en/settings`);
    const [opened] = await Promise.all([
      page.context().waitForEvent('page'),
      page.locator('[data-account-link="sessions"] a').click(),
    ]);
    await expect(opened.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30000 });
    // Signed out, the auth server sends this address to the profile app instead
    expect(new URL(opened.url()).pathname).toBe('/settings/sessions');
    expect(new URL(opened.url()).origin).toBe(target().auth);
  });
});
