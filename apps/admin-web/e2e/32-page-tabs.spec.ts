/**
 * Long admin pages split into tabs (owner, 2026-11-30: "pages like delivery should be split to tabs if not more
 * pages"; regrouped 2026-12-01 into Media pipeline and Analytics). Media pipeline, Analytics, Operations, Costs,
 * Newsletter, Users and Captions & translation each have one tab bar (components/PageTabs.tsx): a nav of
 * links, the current one aria-current="page". Every tab is its own route, so a link, Back/Forward and a reload keep
 * it; the sidebar keeps one entry per area, the breadcrumb names the tab and ⌘K jumps to it. Keyboard, Arabic (right
 * to left) and a phone width (the page never scrolls sideways). Read-only: it opens pages and changes nothing.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { storageStatePath } from './support/env';
import { clippedTables, expectDirection, horizontalOverflow, setPreferences } from './support/ui';

test.use({ storageState: storageStatePath('superadmin'), contextOptions: { reducedMotion: 'reduce' } });

const AREAS = [
  { area: '/media', nav: 'media-tabs', tab: 'media-tab-', tabs: ['/media', '/media/processing', '/media/processing?job=all', '/media/troubleshooting', '/media/delivery', '/media/providers', '/media/playback-failures', '/media/thumbnails', '/media/hdr', '/media/formats', '/media/uploads', '/media/stale-uploads', '/media/backfill'] },
  { area: '/analytics', nav: 'analytics-tabs', tab: 'analytics-tab-', tabs: ['/analytics', '/analytics/web-vitals', '/analytics/playback'] },
  { area: '/operations', nav: 'ops-tabs', tab: 'ops-tab-', tabs: ['/operations', '/operations/worker', '/operations/d1', '/operations/r2', '/operations/queue', '/operations/kv', '/operations/do', '/operations/abuse', '/operations/jobs', '/operations/agents', '/operations/indices'] },
  { area: '/costs', nav: 'costs-tabs', tab: 'costs-tab-', tabs: ['/costs', '/costs/cloudflare', '/costs/trend', '/costs/fixed', '/costs/alerts', '/costs/connections', '/costs/rates'] },
  { area: '/platform-settings', nav: 'platform-settings-tabs', tab: 'platform-settings-tab-', tabs: ['/platform-settings', '/platform-settings/retention', '/platform-settings/notifications', '/platform-settings/integrations', '/platform-settings/credentials'] },
  { area: '/discovery', nav: 'discovery-tabs', tab: 'discovery-tab-', tabs: ['/discovery', '/discovery/featured', '/discovery/home', '/discovery/channels', '/discovery/exclusions', '/discovery/history'] },
  { area: '/ads', nav: 'ads-tabs', tab: 'ads-tab-', tabs: ['/ads', '/ads/sponsors', '/ads/places', '/ads/refused', '/ads/history'] },
  { area: '/live-streaming', nav: 'live-streaming-tabs', tab: 'live-streaming-tab-', tabs: ['/live-streaming', '/live-streaming/overrides', '/live-streaming/sessions', '/live-streaming/comparison', '/live-streaming/history'] },
  { area: '/social', nav: 'social-tabs', tab: 'social-tab-', tabs: ['/social', '/social/credentials', '/social/accounts', '/social/activity', '/social/history'] },
  { area: '/status', nav: 'status-tabs', tab: 'status-tab-', tabs: ['/status', '/status/new', '/status/checks', '/status/subscriptions', '/status/webhooks'] },
  { area: '/newsletter', nav: 'newsletter-tabs', tab: 'newsletter-tab-', tabs: ['/newsletter', '/newsletter/subscribers'] },
  { area: '/comments', nav: 'comments-tabs', tab: 'comments-tab-', tabs: ['/comments', '/comments/settings'] },
  { area: '/users', nav: 'users-tabs', tab: 'users-tab-', tabs: ['/users', '/users/invites'] },
  { area: '/captions-settings', nav: 'captions-tabs', tab: 'captions-tab-', tabs: ['/captions-settings', '/captions-settings/transcription', '/captions-settings/translation', '/captions-settings/deepl-key', '/captions-settings/titles', '/captions-settings/quran', '/captions-settings/history'] },
] as const;

async function ready(page: Page, nav: string) {
  const strip = page.getByTestId(nav);
  await expect(strip).toBeVisible({ timeout: 30_000 });
  await expect(strip).not.toHaveAttribute('data-measuring', /.*/);
  return strip;
}

/** Opens a tab from the row, or from More when it does not fit (which tabs fit depends on the machine's fonts) */
async function openTab(page: Page, nav: string, prefix: string, id: string) {
  await ready(page, nav);
  const inRow = page.getByTestId(`${prefix}${id}`);
  if (await inRow.isVisible()) return inRow.click();
  await page.getByTestId(`${nav}-more`).click();
  await page.getByTestId(`${nav}-menu-${id}`).click();
}

test.describe('page tabs', () => {
  test.skip(({ isMobile }) => isMobile, 'viewports are set per test');

  test('TABS-01 Media pipeline: each tab is a link to its own route; Back, Forward and a reload keep the tab', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await page.goto('/media');
    const strip = await ready(page, 'media-tabs');
    await expect(strip).toHaveRole('navigation');
    await expect(strip).toHaveAccessibleName('Media pipeline sections');
    await expect(page.getByTestId('media-tab-overview')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('media-tab-processing')).toHaveAttribute('href', '/media/processing');
    await expect(page.getByTestId('delivery-live')).toBeVisible();

    await page.getByTestId('media-tab-processing').click();
    await page.waitForURL(/\/media\/processing$/);
    await expect(page.getByTestId('media-tab-processing')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('media-tab-overview')).not.toHaveAttribute('aria-current', /.*/);
    // Only this tab's section is on the page: the one list of videos, each with its R2 transcode
    await expect(page.getByTestId('media-processing')).toBeVisible();
    await expect(page.getByTestId('delivery-live')).toHaveCount(0);
    await expect(page.getByTestId('transcode-troubleshooting')).toHaveCount(0);

    await openTab(page, 'media-tabs', 'media-tab-', 'hdr');
    await page.waitForURL(/\/media\/hdr$/);
    await expect(page.getByTestId('hdr-check')).toBeVisible();
    await expect(page.getByTestId('media-processing')).toHaveCount(0);

    await page.goBack();
    await page.waitForURL(/\/media\/processing$/);
    await expect(page.getByTestId('media-tab-processing')).toHaveAttribute('aria-current', 'page');
    await page.goForward();
    await page.waitForURL(/\/media\/hdr$/);
    await page.reload();
    await expect(page.getByTestId('media-tab-hdr')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('hdr-check')).toBeVisible();
  });

  test('TABS-01b a slow page: a press shows the progress bar at once, from the row and from More, until the page is there', async ({ page }) => {
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    // Only the page a press asks for is held back (a client move asks with the rsc header)
    let release: () => void = () => {};
    await page.route(/\/media\/(processing|backfill)/, async (route) => {
      if (route.request().headers()['rsc'] && !route.request().headers()['next-router-prefetch']) await new Promise<void>((go) => (release = go));
      await route.continue();
    });
    const bar = page.getByTestId('nav-progress');
    for (const [width, id] of [[1280, 'processing'], [390, 'backfill']] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/media');
      await ready(page, 'media-tabs');
      await expect(bar).toHaveCount(0);
      await openTab(page, 'media-tabs', 'media-tab-', id);
      await expect(bar).toHaveCount(1);
      release();
      await page.waitForURL(new RegExp(`/media/${id}$`));
      await expect(bar).toHaveCount(0);
    }
  });

  test('TABS-01c without JavaScript the tabs show and work', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, javaScriptEnabled: false, storageState: storageStatePath('superadmin'), viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.goto('/users');
    const invites = page.getByTestId('users-tab-invites');
    await expect(invites).toBeVisible();
    await expect(page.getByTestId('users-tabs-more')).toBeHidden();
    await invites.click();
    await expect(page).toHaveURL(/\/users\/invites$/);
    await expect(invites).toHaveAttribute('aria-current', 'page');
    await context.close();
  });

  test('TABS-02 the sidebar keeps one entry per area (current on every tab) and the breadcrumb names the tab', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await page.goto('/media/troubleshooting');
    await ready(page, 'media-tabs');
    const sidebar = page.getByRole('navigation', { name: 'Main navigation' });
    // Visible ones: the language button's row for larger text (NAV.md) links to this same page, out of sight here
    await expect(sidebar.locator('a[href^="/media"]:visible')).toHaveCount(1);
    await expect(sidebar.locator('a[href="/media"]')).toHaveAttribute('aria-current', 'page');
    // Never two entries called "Videos": the catalogue is Content › Videos, the pipeline's list is Processing
    await expect(sidebar.getByRole('link', { name: 'Videos', exact: true })).toHaveCount(1);
    await expect(page.getByTestId('media-tab-processing')).toHaveText('Processing');
    const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
    await expect(crumbs.getByRole('link', { name: 'Media pipeline' })).toHaveAttribute('href', '/media');
    await expect(crumbs.locator('[aria-current="page"]')).toHaveText('Troubleshooting');
    await page.goto('/analytics/web-vitals');
    await expect(sidebar.locator('a[href="/analytics"]')).toHaveAttribute('aria-current', 'page');
    await expect(crumbs.locator('[aria-current="page"]')).toHaveText('Web vitals');
    await page.goto('/costs/fixed');
    await expect(crumbs.locator('[aria-current="page"]')).toHaveText('Fixed costs');
  });

  test('TABS-03 ⌘K jumps to a tab', async ({ page }) => {
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await page.goto('/dashboard');
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
    const input = page.getByTestId('command-input');
    await expect(input).toBeFocused();
    await input.fill('media pipeline processing');
    const option = page.getByTestId('command-option').filter({ hasText: /Media pipeline.*Processing/ });
    await expect(option).toHaveCount(1);
    await expect(option).toContainText('›');
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/media\/processing$/);
    await expect(page.getByTestId('media-tab-processing')).toHaveAttribute('aria-current', 'page');
  });

  test('TABS-04 keyboard: Tab reaches the tabs in order and Enter opens one', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await page.goto('/newsletter');
    await ready(page, 'newsletter-tabs');
    await page.getByTestId('newsletter-tab-issues').focus();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('newsletter-tab-subscribers')).toBeFocused();
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/newsletter\/subscribers$/);
    await expect(page.getByTestId('newsletter-tab-subscribers')).toHaveAttribute('aria-current', 'page');
  });

  test('TABS-06 Users and Invites are tabs of Users (no Invites button; Invite creator button stays)', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await page.goto('/users');
    await ready(page, 'users-tabs');
    await expect(page.getByTestId('users-invites-link')).toHaveCount(0);
    await expect(page.getByTestId('users-invite-new')).toHaveAttribute('href', '/users/invites/new');
    await expect(page.getByTestId('users-tab-users')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('users-tab-invites')).toHaveAttribute('href', '/users/invites');
    const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
    await expect(crumbs.locator('li')).toHaveText(['People', 'Users']);

    await page.getByTestId('users-tab-users').focus();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('users-tab-invites')).toBeFocused();
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/users\/invites$/);
    await expect(page.getByTestId('users-tab-invites')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('users-tab-users')).not.toHaveAttribute('aria-current', /.*/);
    await expect(page.getByTestId('invite-new')).toHaveAttribute('href', '/users/invites/new');

    await expect(crumbs.getByRole('link', { name: 'Users' })).toHaveAttribute('href', '/users');
    await expect(crumbs.locator('[aria-current="page"]')).toHaveText('Invites');
  });

  // One test per area and language: every area in one test outran the 90 s test time once more pages had tab bars
  for (const locale of ['en', 'ar'] as const) {
    for (const { area, nav, tabs } of AREAS) {
      test(`TABS-05 every tab of ${area} opens at 390px in ${locale}: one row, mirrored in Arabic, no sideways page scroll, no table cut off`, async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await setPreferences(page, { locale, theme: 'dark' });
        for (const path of tabs) {
          await page.goto(path);
          const strip = await ready(page, nav);
          await expectDirection(page, locale);
          expect(await horizontalOverflow(page), `${path} ${locale}: the page scrolls sideways`).toBeLessThanOrEqual(0);
          // Nor is a table cut off inside its own box: tables stack on a phone (Transcodes' Retry was off screen)
          if (path === '/costs/trend') {
            const chart = page.getByTestId('costs-trend');
            await chart.locator('summary').click();
            await expect(chart.getByRole('table')).toBeVisible();
          }
          expect(await clippedTables(page), `${path} ${locale}: tables cut off at 390px`).toEqual([]);
          const links = strip.locator('a');
          const boxes = await links.evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { top: Math.round(r.top), left: r.left, right: r.right }; }));
          expect(new Set(boxes.map((b) => b.top)).size, `${path}: one row`).toBe(1);
          for (const b of boxes) expect(b.left >= -1 && b.right <= 391, `${path}: a tab inside the window`).toBe(true);
          // The first tab sits at the reading start: the left in English, the right in Arabic
          if (boxes.length > 1) expect(locale === 'ar' ? boxes[0].left > boxes[1].left : boxes[0].left < boxes[1].left, `${path}: tab order follows the reading direction`).toBe(true);
          await expect(strip.locator('[aria-current="page"]')).toHaveCount(1);
        }
      });
    }
  }
});
