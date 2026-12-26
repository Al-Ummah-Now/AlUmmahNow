import { expect, type Locator, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { ADMIN_WEB_URL, OPENAUTH_URL, type Account } from './env';
import { fillSecret } from './secret-fill';
import type { Locale, Theme } from '../../src/i18n/config';

/**
 * Log in through the real auth server password form. Specs that call this set
 * test.use({ trace: 'off' }) at the top level (see fillSecret).
 */
export async function uiLogin(page: Page, account: Account, expectedPath: RegExp = /\/dashboard$/) {
  await page.goto('/login');
  await page.waitForURL((url) => url.href.startsWith(OPENAUTH_URL) || expectedPath.test(url.pathname));
  if (page.url().startsWith(OPENAUTH_URL)) {
    await page.locator('input[name="email"]').fill(account.email);
    // Seed password: never through fill(), whose step title the HTML report keeps
    await fillSecret(page.locator('input[name="password"]'), account.password);
    // The click must not wait for the navigation it starts: that is the whole sign-in (the issuer's
    // POST, its redirect to /authorize, the callback's token exchange, then the first page), and
    // Playwright holds a click to its 15 s action timeout while it waits ("waiting for scheduled
    // navigations to finish"). On a loaded stack (WebKit job: 4 browsers beside the stack) that chain
    // took over 15 s with every step answering, and AUTH-03 failed with the click "done" (#1941). The wait
    // below is on the real outcome, with its own longer budget.
    await page.locator('button[data-component="button"]:not([type="button"])').click({ noWaitAfter: true });
  }
  await waitForSignedIn(page, expectedPath);
}

/**
 * Until the browser is on the page it signs in to, or the issuer's form comes back with its error
 * (a wrong password re-renders the form with a `form-alert`): that fails at once with the message,
 * instead of after the 45 s the redirect chain may legitimately take.
 */
async function waitForSignedIn(page: Page, expectedPath: RegExp) {
  const refused = page.locator('[data-component="form-alert"]').filter({ hasText: /\S/ }).first();
  await Promise.race([
    page.waitForURL((url) => expectedPath.test(url.pathname), { timeout: 45_000 }),
    refused.waitFor({ state: 'visible', timeout: 45_000 }).then(async () => {
      throw new Error(`the sign-in form refused the login: ${(await refused.innerText()).trim()}`);
    }),
  ]);
}

/**
 * The main navigation (sidebar). On phones it is a drawer behind the menu button and hidden from
 * the accessibility tree until opened, so open it first; on wider screens it is always there.
 * PR runs test the deployed QA build, which may still have the old top nav (no admin-sidebar):
 * then the nav is the always-visible "Main navigation" landmark.
 */
export async function openMainNav(page: Page) {
  const sidebar = page.getByTestId('admin-sidebar');
  if ((await sidebar.count()) === 0) {
    const legacy = page.getByRole('navigation', { name: /^(Main navigation|التنقل الرئيسي)$/ });
    await expect(legacy).toBeVisible();
    return legacy;
  }
  const menu = page.getByTestId('nav-open');
  if ((await menu.isVisible()) && !(await sidebar.isVisible())) await menu.click();
  await expect(sidebar).toBeVisible();
  return sidebar;
}

/**
 * Sign out from the top bar. Since the shared nav (docs/design/NAV.md) the one sign-out entry is
 * in the account menu; the deployed QA build a PR runs against may still have the separate
 * "Log out" button (logout-button), so both are handled.
 */
export async function clickSignOut(page: Page) {
  const legacy = page.getByTestId('logout-button');
  if (await legacy.isVisible().catch(() => false)) {
    await legacy.click();
    return;
  }
  const trigger = page.getByTestId('account-menu-trigger');
  await expect(trigger).toBeVisible();
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
  await page.getByTestId('account-menu').getByTestId('account-sign-out-all').click();
}

/** The account control at the top bar's inline end: the menu button (or the old "Log out"). */
export async function accountControl(page: Page) {
  const legacy = page.getByTestId('logout-button');
  if (await legacy.isVisible().catch(() => false)) return legacy;
  return page.getByTestId('account-menu-trigger');
}

/**
 * The light/dark mode on <html>: data-color-mode is the saved choice (absent = none yet, the device
 * decides) and the .dark class is what shows. No "System" option (owner decision 2026-11-13).
 */
export async function expectColorMode(page: Page, mode: Theme | null) {
  const html = page.locator('html');
  if (mode === null) await expect(html).not.toHaveAttribute('data-color-mode', /./);
  else {
    await expect(html).toHaveAttribute('data-color-mode', mode);
    if (mode === 'dark') await expect(html).toHaveClass(/\bdark\b/);
    else await expect(html).not.toHaveClass(/\bdark\b/);
  }
}

/**
 * A language / light-dark control. Since the unified header (docs/design/NAV.md "Header") they sit in
 * the top bar at every width; the deployed QA build a PR runs against may still have them in the
 * sidebar footer, behind the phone drawer, so the drawer is opened only when the control is not shown.
 */
export async function headerControl(page: Page, testId: 'theme-toggle' | 'language-toggle') {
  const control = page.getByTestId(testId);
  await control.waitFor({ state: 'attached' });
  if (!(await control.isVisible())) await openMainNav(page);
  return control;
}

/**
 * Wait for the server refresh a preference starts (PreferencesControls: router.refresh() in a
 * transition, aria-busy while pending). Navigating while it is in flight is interrupted by it in WebKit.
 */
async function preferenceSettled(page: Page, control: ReturnType<Page['getByTestId']>) {
  await expect(page.locator('[aria-busy]').filter({ has: control })).toHaveAttribute('aria-busy', 'false', { timeout: 15_000 });
}

/**
 * Switch the language with the header's language button (the other language's own name; the
 * admin_locale cookie, then a refresh of this page), or the old select on a build before it.
 */
export async function chooseLanguage(page: Page, locale: Locale) {
  const toggle = page.getByTestId('language-toggle');
  await toggle.or(page.getByTestId('language-select')).first().waitFor({ state: 'attached' });
  if ((await toggle.count()) > 0) {
    if ((await page.locator('html').getAttribute('lang')) !== locale) await toggle.click();
    await expectDirection(page, locale);
    await preferenceSettled(page, toggle);
    return;
  }
  await openMainNav(page);
  await page.getByTestId('language-select').selectOption(locale);
}

/**
 * Switch to Light or Dark with the header's toggle (one icon button named for the mode it
 * switches to, as on the videos site), and wait for the refresh. A no-op when it already shows.
 */
export async function chooseTheme(page: Page, theme: Theme) {
  const button = await headerControl(page, 'theme-toggle');
  const shown = (await page.locator('html').getAttribute('class'))?.split(/\s+/).includes('dark') ? 'dark' : 'light';
  if (shown !== theme) await button.click();
  await expect(button).toHaveAccessibleName(theme === 'dark' ? /^(Switch to light mode|التبديل إلى الوضع الفاتح)$/ : /^(Switch to dark mode|التبديل إلى الوضع الداكن)$/);
  await preferenceSettled(page, button);
}

/** Persist UI preferences the same way the preference selects do. */
export async function setPreferences(page: Page, prefs: { locale?: Locale; theme?: Theme }) {
  const url = new URL(page.url() === 'about:blank' ? ADMIN_WEB_URL : page.url());
  const cookies = [];
  if (prefs.locale) cookies.push({ name: 'admin_locale', value: prefs.locale, domain: url.hostname, path: '/' });
  if (prefs.theme) cookies.push({ name: 'admin_theme', value: prefs.theme, domain: url.hostname, path: '/' });
  await page.context().addCookies(cookies);
}

export async function expectDirection(page: Page, locale: Locale) {
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
  await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
}

/**
 * Run axe (WCAG 2.1 A/AA) and fail with a readable summary of violations.
 */
export async function expectNoAxeViolations(page: Page, context: string, options: { skipFrames?: string[] } = {}) {
  let builder = new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']);
  // A sandboxed srcdoc frame (the email preview) breaks axe's helper page in WebKit: leave the frame out and
  // run frame by frame in the page itself (legacy mode opens no helper page)
  if (options.skipFrames?.length) {
    for (const selector of options.skipFrames) builder = builder.exclude(selector);
    builder = builder.setLegacyMode(true);
  }
  const results = await builder.analyze();
  const summary = results.violations.map((v) => ({
    id: v.id,
    impact: v.impact,
    help: v.help,
    targets: v.nodes.slice(0, 5).map((n) => `${n.target.join(' ')} :: ${(n.failureSummary ?? '').replace(/\s+/g, ' ').slice(0, 200)}`),
  }));
  expect(summary, `axe violations on ${context}`).toEqual([]);
}

/** Computed background colour of <body>, as an [r, g, b] triple. */
/** The page's background colour: the body's, or html's when the body is transparent (the Fawanees street paints the page on html). */
export async function bodyBackground(page: Page): Promise<[number, number, number]> {
  const color = await page.evaluate(() => {
    const transparent = (c: string) => c === 'transparent' || /rgba\([^)]*,\s*0\)$/.test(c);
    const body = getComputedStyle(document.body).backgroundColor;
    return transparent(body) ? getComputedStyle(document.documentElement).backgroundColor : body;
  });
  const match = color.match(/\d+(\.\d+)?/g)?.map(Number) ?? [0, 0, 0];
  return [match[0], match[1], match[2]];
}

export const isDark = ([r, g, b]: [number, number, number]) => (r * 299 + g * 587 + b * 114) / 1000 < 128;

/** Elements whose box extends past the viewport horizontally (RTL/mobile overflow). */
export async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

/**
 * The elements sticking out of the window sideways (the innermost few, with their boxes), for a
 * failure message that says what makes the page scroll instead of only by how much. The closed
 * navigation drawer sits off screen on purpose and is left out.
 */
export async function sidewaysCulprits(page: Page): Promise<string> {
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll('body *'))) {
      if (el.closest('.shell-rail, .sr-only')) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || (r.right <= width + 0.5 && r.left >= -0.5)) continue;
      if (Array.from(el.children).some((c) => { const cr = c.getBoundingClientRect(); return cr.width && (cr.right > width + 0.5 || cr.left < -0.5); })) continue;
      const cls = (el.getAttribute('class') ?? '').slice(0, 80);
      out.push(`${el.tagName.toLowerCase()}${el.getAttribute('data-testid') ? `[${el.getAttribute('data-testid')}]` : ''}.${cls} ${Math.round(r.left)}..${Math.round(r.right)} "${(el.textContent ?? '').trim().slice(0, 40)}"`);
      if (out.length >= 6) break;
    }
    return out.join(' | ') || 'nothing found';
  });
}

/**
 * The tables on the page that are cut off inside their own box: the table, or the scrolling box
 * around it, is wider inside than it shows (scrollWidth > clientWidth). The page does not scroll
 * sideways then, but a reader sees cut-off columns with no sign that there is more (owner: admin
 * tables stack on a phone). Hidden tables (a closed "Show as table") are left out.
 */
export async function clippedTables(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    for (const table of Array.from(document.querySelectorAll('main table'))) {
      if (table.getClientRects().length === 0) continue;
      let box: Element = table;
      for (let el = table.parentElement; el && el !== document.body; el = el.parentElement) {
        if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(el).overflowX)) { box = el; break; }
      }
      const cut = Math.max(table.scrollWidth - table.clientWidth, box.scrollWidth - box.clientWidth);
      if (cut > 1) out.push(`${table.getAttribute('data-testid') ?? table.querySelector('caption')?.textContent?.trim() ?? 'table'} (${cut}px cut off)`);
    }
    return out;
  });
}

/**
 * Waits until React has hydrated `locator` (it carries React's props). Text typed into a
 * server-rendered controlled field before that is reset by hydration (NEWSLETTER-02 on WebKit,
 * #1459: the first field filled came back empty).
 * Only "not yet" is asked again; any other error, such as a locator that fits two elements, is
 * shown as it is.
 */
export async function waitForHydration(locator: import('@playwright/test').Locator) {
  await expect(locator).toBeAttached({ timeout: 30_000 });
  await expect
    .poll(
      () =>
        locator
          .evaluate((el) => Object.keys(el).some((k) => k.startsWith('__reactProps$')), undefined, { timeout: 5_000 })
          .catch((error: unknown) => {
            if (isNotYet(error)) return false;
            throw error;
          }),
      { message: 'the field never hydrated', timeout: 30_000 },
    )
    .toBe(true);
}

/** The element went away while it was asked: a navigation, or React put a new one in its place */
function isNotYet(error: unknown): boolean {
  const text = String(error);
  if (text.includes('strict mode violation')) return false;
  return /Timeout \d+ms exceeded|context was destroyed|because of a navigation|not attached to the DOM/i.test(text);
}

/**
 * Picks an option in the admin Select (components/select; there is no native <select> in admin, so
 * Playwright's selectOption does not apply): opens the combobox, clicks the option with that value
 * and waits for the button to show it.
 */
export async function pickOption(select: Locator, value: string) {
  const list = select.page().locator(`[id="${await select.getAttribute('aria-controls')}"]`);
  await select.click();
  await list.locator(`[role="option"][data-value="${value}"]`).click();
  await expect(select).toHaveAttribute('data-value', value);
}

/** The option labels of an admin Select, in order (read from its listbox, open or not). */
export async function optionTexts(select: Locator): Promise<string[]> {
  const list = select.page().locator(`[id="${await select.getAttribute('aria-controls')}"]`);
  return (await list.locator('[role="option"]').allTextContents()).map((s) => s.trim());
}

/**
 * The options of an admin Select (its listbox sits next to the button, open or not), or the one
 * with a value. Use them where a native <select> would be read with locator('option').
 */
export function selectOptions(select: Locator): Locator {
  return select.locator('xpath=following-sibling::ul[@role="listbox"]').locator('[role="option"]');
}
export function selectOption(select: Locator, value: string): Locator {
  return select.locator('xpath=following-sibling::ul[@role="listbox"]').locator(`[role="option"][data-value="${value}"]`);
}

/**
 * Opens a tab of a page's tab row (`<area>-tabs`): in the row, or under More where it doesn't fit (phones). Retried,
 * because the row moves tabs into More once it has measured them.
 */
export async function openTab(page: Page, area: string, id: string): Promise<void> {
  const inRow = page.getByTestId(`${area}-tab-${id}`);
  const inMenu = page.getByTestId(`${area}-tabs-menu-${id}`);
  await expect(async () => {
    if (await inRow.isVisible()) return inRow.click({ timeout: 2_000 });
    if (!(await inMenu.isVisible())) await page.getByTestId(`${area}-tabs-more`).click({ timeout: 2_000 });
    await inMenu.click({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}
