/**
 * Release regression R1: sign-up → email code → sign-in → session, web client.
 *
 * Incident 2026-11-07: login() authorized with /api/callback?locale=en and the
 * callback exchanged with /api/callback; the issuer rejected every code and each
 * sign-in ended on /en/auth/error. This drives the real OAuth round trip through
 * the UI and fails on any error hop.
 */
import { appendFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import { sinkEmail, target } from './targets';
import {
  completeRegistration,
  expectHydrated,
  expectNoErrorHop,
  expectSignedIn,
  recordNavigations,
  startSignIn,
  submitPasswordSignIn,
  webAccessToken,
} from './web-session';

// This file signs users in through the auth server: its traces would hold the
// typed password and email code (fillSecret args, form POST bodies). Trace off.
test.use({ trace: 'off' });

test.describe('Release R1: web sign-up and sign-in', () => {
  for (const locale of ['en', 'ar'] as const) {
    test(`register, then sign in again from a fresh session (${locale})`, async ({ page, context }) => {
      const email = sinkEmail(`r1-web-${locale}`);
      const navigations = recordNavigations(page);

      // Sign-up: auth server registration form → code from the sink → callback
      await startSignIn(page, locale);
      await completeRegistration(page, email);
      await expectSignedIn(page, locale);

      // Sign-in with no session to fall back on: a full authorize → code → exchange
      await context.clearCookies();
      await startSignIn(page, locale);
      await submitPasswordSignIn(page, email);
      await expectSignedIn(page, locale);
      expect(page.url()).not.toContain('/auth/error');

      expectNoErrorHop(navigations);
    });
  }

  test('first sign-up from a library deep link returns to the deep link after profile creation (#721)', async ({ page }) => {
    const email = sinkEmail('r1-deeplink-en');
    const navigations = recordNavigations(page);

    // Start on a signed-out library deep link and use its sign-in button
    await page.goto(`${target().web}/en/library/watch-later`);
    const signIn = page.getByTestId('library-sign-in');
    await expect(signIn).toBeVisible({ timeout: 30000 });
    await signIn.click({ noWaitAfter: true });
    await expect(page).toHaveURL(new RegExp(`^${target().auth}`), { timeout: 30000 });

    await completeRegistration(page, email);
    await expectSignedIn(page, 'en');

    // Record userId so run teardown erases the profile row created below
    const session = await webAccessToken(page);
    if (process.env.E2E_RUN_USER_IDS_FILE && session.userId) {
      appendFileSync(process.env.E2E_RUN_USER_IDS_FILE, `${session.userId}\n`);
    }

    // Callback carried the deep link through profile creation
    const createUrl = new URL(page.url());
    expect(createUrl.pathname).toBe('/en/profile/create');
    expect(createUrl.searchParams.get('return')).toBe('/en/library/watch-later');

    const firstName = page.locator('input[name="firstNameEn"]');
    const form = page.locator('form').filter({ has: firstName });
    const submit = form.locator('button[type="submit"]');
    await expect(firstName).toBeVisible({ timeout: 30000 });
    await expectHydrated(submit);
    await firstName.fill('DeepLink');
    await submit.click();

    // Lands back on Watch later, signed in, rather than the home page
    await expect(page).toHaveURL(`${target().web}/en/library/watch-later`, { timeout: 30000 });
    await expect(page.getByTestId('library-watch-later-page')).toBeVisible({ timeout: 30000 });
    expectNoErrorHop(navigations);
  });
});
