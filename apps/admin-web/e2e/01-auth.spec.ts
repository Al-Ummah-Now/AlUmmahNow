import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { ADMIN_WEB_URL, OPENAUTH_URL, RUN_ACCOUNTS_ONLY, RUN_ID, accounts, storageStatePath } from './support/env';
import { clickSignOut, uiLogin } from './support/ui';
import { skipUntilSignInDeployed } from './support/deployed';

// AUTH-03/04/05/12/15 type a password (uiLogin): a trace would hold it in the
// fillSecret args and the sign-in POST body. Trace off for this file.
// accounts.admin / accounts.nonadmin are this job's own run accounts in run
// mode (support/env.ts), so the sign-outs below never end another run's
// sessions; the moderator is always the QA seed.
test.use({ trace: 'off' });

const PROTECTED = ['/dashboard', '/moderation', '/translations', '/operations/indices', '/moderation/reports/does-not-exist'];

test.describe('authentication - signed out', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  for (const path of PROTECTED) {
    test(`AUTH-01 ${path} redirects to the auth server when signed out`, async ({ page }) => {
      const authorize = page.waitForRequest((req) => req.url().startsWith(`${OPENAUTH_URL}/authorize`));
      await page.goto(path);
      // The authorize request must point back at this app's callback
      const url = new URL((await authorize).url());
      expect(url.searchParams.get('redirect_uri')).toBe(`${ADMIN_WEB_URL}/api/callback`);
      expect(url.searchParams.get('response_type')).toBe('code');
      await page.waitForURL((u) => u.href.startsWith(OPENAUTH_URL));
      await expect(page.locator('input[name="email"]')).toBeVisible();
    });
  }

  test('AUTH-02 home page goes straight to sign-in when signed out (no "Please log in" page)', async ({ page }) => {
    await skipUntilSignInDeployed();
    const authorize = page.waitForRequest((req) => req.url().startsWith(`${OPENAUTH_URL}/authorize`));
    await page.goto('/');
    // No prompt: the auth server signs an existing browser session in silently
    expect(new URL((await authorize).url()).searchParams.get('prompt')).toBeNull();
    await page.waitForURL((u) => u.href.startsWith(OPENAUTH_URL));
    await expect(page.locator('input[name="email"]')).toBeVisible();
  });

  test('AUTH-03 admin can log in through the auth server', async ({ page }) => {
    await uiLogin(page, accounts.admin);
    await expect(page.getByRole('heading', { name: 'Admin Dashboard' })).toBeVisible();
    const cookies = await page.context().cookies();
    const session = cookies.find((c) => c.name === 'admin_session');
    expect(session?.httpOnly).toBe(true);
    // Secure on https (deployed); not over plain http on localhost, where WebKit and Firefox drop it
    // (session-cookie.ts)
    expect(session?.secure).toBe(ADMIN_WEB_URL.startsWith('https'));
  });

  test('AUTH-04 moderator can log in through the auth server', async ({ page }) => {
    await uiLogin(page, accounts.moderator);
    await expect(page.getByRole('heading', { name: 'Admin Dashboard' })).toBeVisible();
  });

  // A sign-in is a redirect chain (issuer POST → /authorize → callback → dashboard). On a loaded
  // stack it took longer than the 15 s action timeout (#1941). The issuer's answer is held back
  // for 17 s here, so the chain is always longer than that: the helper must wait for the sign-in
  // itself, not time out inside the click.
  test('AUTH-16 a sign-in that takes longer than an action timeout still completes', async ({ page }) => {
    await page.route(`${OPENAUTH_URL}/password/authorize**`, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await new Promise((resolve) => setTimeout(resolve, 17_000));
      await route.fallback();
    });
    await uiLogin(page, accounts.admin);
    await expect(page.getByRole('heading', { name: 'Admin Dashboard' })).toBeVisible();
  });

  test('AUTH-05 a user without an admin role is sent to access denied', async ({ page }) => {
    await uiLogin(page, accounts.nonadmin, /\/access-denied$/);
    await expect(page.getByRole('heading', { name: 'Access Denied' })).toBeVisible();
    await expect(page.getByText('Admin or moderator role is required.')).toBeVisible();
    const cookies = await page.context().cookies();
    expect(cookies.find((c) => c.name === 'admin_session')).toBeUndefined();
  });

  test('AUTH-06 a forged session cookie is rejected', async ({ page, context }) => {
    const forged = JSON.stringify({
      user: { id: 'x', email: 'forged@example.com', role: 'super_admin' },
      accessToken: 'a.b.c',
      refreshToken: 'r',
    });
    await context.addCookies([
      { name: 'admin_session', value: encodeURIComponent(forged), url: ADMIN_WEB_URL },
    ]);
    await page.goto('/dashboard');
    await page.waitForURL((url) => url.href.startsWith(OPENAUTH_URL));
    expect(await page.content()).not.toContain('forged@example.com');
  });

  test('AUTH-07 login error codes render a localized message with a retry link', async ({ page }) => {
    await page.goto('/login?error=exchange_failed');
    await expect(page.getByTestId('login-error')).toHaveText('Failed to exchange authorization code');
    await expect(page.getByRole('link', { name: 'Try Again' })).toHaveAttribute('href', '/login');

    await page.goto('/login?error=something-unexpected');
    await expect(page.getByTestId('login-error')).toHaveText('An error occurred');
  });

  test('AUTH-08 a callback this browser did not start is refused (state not bound to it)', async ({ page }) => {
    await skipUntilSignInDeployed();
    await page.goto('/api/callback');
    await expect(page).toHaveURL(/\/login\?error=auth_failed$/);
    await expect(page.getByTestId('login-error')).toHaveText('Authentication failed');
  });

  test('AUTH-09 a forged callback with a code is refused without a session', async ({ page, context }) => {
    await skipUntilSignInDeployed();
    await page.goto('/api/callback?code=not-a-real-code&state=forged.Lw');
    await expect(page).toHaveURL(/\/login\?error=auth_failed$/);
    await expect(page.getByTestId('login-error')).toBeVisible();
    expect((await context.cookies()).find((c) => c.name === 'admin_session')).toBeUndefined();
  });
});

test.describe('authentication - signed in', () => {
  test('AUTH-10 /login while signed in goes straight to the dashboard', async ({ page }) => {
    await page.goto('/login');
    await expect(page).toHaveURL(/\/dashboard$/);
  });

  test('AUTH-11 home page takes the signed-in admin to the dashboard', async ({ page }) => {
    await skipUntilSignInDeployed();
    await page.goto('/');
    await expect(page).toHaveURL(/\/dashboard$/);
  });
});

test.describe('access denied page', () => {
  test.use({ storageState: storageStatePath('nonadmin') });

  test('AUTH-14 a denied user gets no admin session and cannot reach admin pages', async ({ page, context }) => {
    await page.goto('/access-denied');
    await expect(page.getByRole('heading', { name: 'Access Denied' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Go to Main Site' })).toBeVisible();
    // Signed in without the role: the header shows the account (to switch), never "Sign in"
    // (release v2026.11.15.2, signed-in-everywhere.spec.ts)
    const header = page.locator('header.aun-header');
    await expect(header.getByTestId('account-menu-trigger')).toBeVisible();
    await expect(header.getByTestId('header-sign-in')).toHaveCount(0);
    expect((await context.cookies()).find((c) => c.name === 'admin_session')).toBeUndefined();
    // Since auth #196 the auth server keeps an SSO session: /dashboard → /login →
    // /authorize answers silently with a code, and the callback checks the role
    // again and refuses. The user goes through the auth server and lands back on
    // access-denied; no admin page renders and no admin session is ever issued.
    const hops: string[] = [];
    page.on('request', (r) => {
      if (r.isNavigationRequest() && r.frame() === page.mainFrame()) hops.push(r.url());
    });
    await page.goto('/dashboard');
    await expect(page).toHaveURL(`${ADMIN_WEB_URL}/access-denied`);
    await expect(page.getByRole('heading', { name: 'Access Denied' })).toBeVisible();
    expect(hops.some((u) => u.startsWith(`${OPENAUTH_URL}/authorize`)), `no auth round trip: ${hops.join(' → ')}`).toBe(true);
    expect((await context.cookies()).find((c) => c.name === 'admin_session')).toBeUndefined();
  });
});

/**
 * Log out is single sign-out (#295): admin-web clears its cookies, then the
 * auth server's /logout ends the shared sign-in and walks every app's
 * front-channel logout before returning here. It revokes that auth browser
 * session, so these tests sign in fresh in an empty context: logging out of
 * the shared storage state would sign out every other test that uses it
 * (AUTH-14 depends on the non-admin's silent sign-in, #417).
 */
test.describe('log out (single sign-out)', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  /**
   * Clicks a log out control and follows the chain back to the home page,
   * which (signed out) goes straight on to the auth server's sign-in form.
   */
  async function logOutThroughAuthServer(page: Page, click: () => Promise<void>) {
    const hops: string[] = [];
    page.on('request', (r) => {
      if (r.isNavigationRequest() && r.frame() === page.mainFrame()) hops.push(r.url());
    });
    await click();
    await page.waitForURL((u) => u.href.startsWith(OPENAUTH_URL) && !u.pathname.startsWith('/logout'), { timeout: 30_000 });
    await expect(page.locator('input[name="password"]')).toBeVisible();
    expect(hops.some((u) => u.startsWith(`${OPENAUTH_URL}/logout`)), `no auth server sign-out: ${hops.join(' → ')}`).toBe(true);
    expect(hops, `never came back to the home page: ${hops.join(' → ')}`).toContain(`${ADMIN_WEB_URL}/`);

    const cookies = await page.context().cookies([ADMIN_WEB_URL, OPENAUTH_URL]);
    expect(cookies.find((c) => c.name === 'admin_session')).toBeUndefined();
    expect(cookies.find((c) => c.name === '__session' && c.value)).toBeUndefined();

    // The shared sign-in is gone: signing in again asks for the password
    await page.goto('/login');
    await page.waitForURL((u) => u.href.startsWith(OPENAUTH_URL), { timeout: 30_000 });
    await expect(page.locator('input[name="password"]')).toBeVisible();
  }

  test('AUTH-12 logout from the nav signs out everywhere', async ({ page }) => {
    test.skip(!RUN_ID, RUN_ACCOUNTS_ONLY);
    test.setTimeout(120_000);
    await skipUntilSignInDeployed();
    await uiLogin(page, accounts.admin);
    // Copy admin_session before sign-out; replaying it afterwards must be refused (#762)
    const copied = (await page.context().cookies(ADMIN_WEB_URL)).find((c) => c.name === 'admin_session');
    if (!copied) throw new Error('Missing admin_session after sign-in');
    const resource = {
      headers: {
        cookie: `${copied.name}=${copied.value}`,
        'sec-fetch-site': 'same-origin',
      },
      maxRedirects: 0,
    };
    const tokenUrl = `${ADMIN_WEB_URL}/api/realtime/token`;
    expect((await page.request.get(tokenUrl, resource)).status()).toBe(200);
    await logOutThroughAuthServer(page, () => clickSignOut(page));

    // Retry with the same copied cookie while KV converges across request paths.
    await expect.poll(async () => {
      const token = await page.request.get(tokenUrl, resource);
      const dashboard = await page.request.get(`${ADMIN_WEB_URL}/dashboard`, resource);
      const location = dashboard.headers()['location'];
      return {
        token: token.status(),
        dashboard: location ? new URL(location, ADMIN_WEB_URL).pathname : null,
      };
    }, { timeout: 75_000, intervals: [500, 1000, 2000] }).toEqual({ token: 401, dashboard: '/login' });
    await page.context().addCookies([copied]);
    await page.goto('/dashboard');
    await page.waitForURL((u) => u.href.startsWith(OPENAUTH_URL), { timeout: 30_000 });
    await expect(page.locator('input[name="password"]')).toBeVisible();
  });

  test('AUTH-13 logout endpoint answers 303 to the auth server sign-out (no form re-POST)', async ({ request }) => {
    const response = await request.post('/api/logout', { maxRedirects: 0 });
    expect(response.status()).toBe(303);
    const location = new URL(response.headers()['location']);
    expect(location.origin + location.pathname).toBe(`${OPENAUTH_URL}/logout`);
    expect(location.searchParams.get('return')).toBe(`${ADMIN_WEB_URL}/`);
  });

  test('AUTH-15 log out from access denied signs out everywhere and returns to the public home page', async ({ page }) => {
    test.skip(!RUN_ID, RUN_ACCOUNTS_ONLY);
    await skipUntilSignInDeployed();
    await uiLogin(page, accounts.nonadmin, /\/access-denied$/);
    await logOutThroughAuthServer(page, () => page.getByRole('button', { name: 'Log out' }).click());
  });
});
