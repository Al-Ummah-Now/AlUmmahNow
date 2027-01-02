/**
 * Ads from the form to the website (docs/features/ads.md): an admin adds an ad with a picture and a link, a visitor sees
 * it on Home and beside a video, the admin turns it off and it is gone, then deletes it. The advertiser is invented; its
 * address is answered by the stack. The video is a stored record without a file. Everything is deleted afterwards.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { LOCAL_STACK, WEB_APP_URL, storageStatePath } from './support/env';
import { stackR2, stackSql } from './support/local-stack';
import { setPreferences, waitForHydration } from './support/ui';

const SEARCH = 'al-ummah-now-search';
const LINK = 'https://dalw.example/wells';
const TAG = Date.now().toString(36);
const VIDEO = `e2e-ads-${TAG}`;
const CHANNEL = `e2e-ads-channel-${TAG}`;
const WORDS = {
  en: { label: 'Ad', home: 'Home', watch: 'Video page', session: 'Your session has ended. Sign in again, then retry.', bad: 'The address has to start with https://.' },
  ar: { label: 'إعلان', home: 'الرئيسية', watch: 'صفحة المرئي', session: 'انتهت جلستك. سجّل الدخول من جديد ثم حاول.', bad: 'يجب أن يبدأ العنوان بـ' },
} as const;

test.use({ storageState: storageStatePath('superadmin') });
test.describe.configure({ mode: 'serial' });

const ads = () => stackSql<{ id: string; enabled: number }>(SEARCH, `SELECT id, enabled FROM ads WHERE link_url = '${LINK}'`);

test.beforeAll(async ({}, testInfo) => {
  test.skip(!LOCAL_STACK || testInfo.project.name !== 'chromium', 'turns ads on for the whole site: one browser on its own stack');
  const at = new Date().toISOString();
  expect((await stackR2('PUT', 'channels', CHANNEL, { id: CHANNEL, userId: 'e2e-ads', name: 'E2E ads', dateCreated: at, dateModified: at })).ok).toBe(true);
  expect((await stackR2('PUT', 'videos', VIDEO, { id: VIDEO, title: 'E2E ads', userId: 'e2e-ads', channelId: CHANNEL, category: 'islamic_history', isPublic: true, uploadStatus: 'ready', duration: 600, width: 1280, height: 720, dateCreated: at, dateModified: at, comments: [], likes: [] })).ok).toBe(true);
});

test.beforeEach(async () => {
  await stackSql(SEARCH, `DELETE FROM ads WHERE link_url = '${LINK}'`);
  // No video has an ad while nobody knows whether it was reported
  await stackSql(SEARCH, `INSERT INTO open_report_sync (id, last_run_at) VALUES (1, ${Date.now()}) ON CONFLICT (id) DO UPDATE SET last_run_at = excluded.last_run_at`);
});

test.afterAll(async ({}, testInfo) => {
  if (!LOCAL_STACK || testInfo.project.name !== 'chromium') return;
  await stackSql(SEARCH, `DELETE FROM ads WHERE link_url = '${LINK}'`);
  await Promise.all([stackR2('DELETE', 'videos', VIDEO), stackR2('DELETE', 'channels', CHANNEL)]);
});

async function showAds(page: Page, on: boolean) {
  const control = page.getByTestId('ads-switch');
  if ((await control.getAttribute('aria-checked')) === String(on)) return;
  await control.click();
  if (on) await page.getByTestId('ads-on-confirm').click();
  await expect(control).toHaveAttribute('aria-checked', String(on));
}

/** Opens the form and fills it; the picture is one of this very page */
async function fill(page: Page, link: string) {
  const picture = await page.screenshot();
  await page.getByTestId('ad-new').click();
  await page.locator('[data-testid="ad-form"] input[type="file"]').setInputFiles({ name: 'well.png', mimeType: 'image/png', buffer: picture });
  await expect(page.getByTestId('ad-preview').locator('img')).toBeVisible();
  await page.getByTestId('ad-link-url').fill(link);
}

for (const locale of ['en', 'ar'] as const) {
  const words = WORDS[locale];

  test(`ADS-01 added, seen on Home and a video page, turned off, gone (${locale})`, async ({ page, browser }) => {
    test.setTimeout(180_000);
    await setPreferences(page, { locale, theme: 'dark' });
    await page.goto('/ads');
    await waitForHydration(page.getByTestId('ad-new'));
    await showAds(page, true);

    await fill(page, 'http://dalw.example/wells');
    await page.getByTestId('ad-save').click();
    await expect(page.getByTestId('ad-problem-link')).toContainText(words.bad);
    await page.getByTestId('ad-link-url').fill(LINK);
    await page.getByTestId('ad-save').click();
    await expect(page.getByTestId('ad-form')).toHaveCount(0);
    const table = page.getByTestId('ads-table');
    await expect(table).toContainText('dalw.example');
    await expect(table).toContainText(words.home);
    await expect(table).toContainText(words.watch);
    const [ad] = await ads();
    expect(ad?.enabled).toBe(1);

    // A low window: the row comes to Home while its place is out of view
    const visitor = await browser.newContext({ viewport: { width: 1280, height: 320 }, storageState: { cookies: [], origins: [] } });
    try {
      const web = await visitor.newPage();
      const card = web.locator(`[data-testid="ad-card"][data-ad="${ad!.id}"]`);
      for (const path of [`/${locale}`, `/${locale}/video/${VIDEO}`]) {
        // The switch and the list of live ads are kept for up to a minute
        await expect(async () => {
          await web.goto(`${WEB_APP_URL}${path}`);
          await expect(card).toBeAttached({ timeout: 10_000 });
        }).toPass({ timeout: 90_000 });
        await expect(card.getByTestId('ad-label')).toHaveText(words.label);
        await expect(card.getByTestId('ad-link')).toHaveText('dalw.example');
        await expect(card.getByTestId('ad-link')).toHaveAttribute('href', LINK);
      }

      await page.getByTestId('ad-on').filter({ visible: true }).click();
      await expect.poll(async () => (await ads())[0]?.enabled).toBe(0);
      for (const path of [`/${locale}`, `/${locale}/video/${VIDEO}`]) {
        await expect(async () => {
          const answered = web.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/api/ads'), { timeout: 10_000 });
          await web.goto(`${WEB_APP_URL}${path}`);
          expect(await (await answered).json()).toMatchObject({ ads: [] });
        }).toPass({ timeout: 90_000 });
        await expect(card).toHaveCount(0);
      }
    } finally {
      await visitor.close();
    }

    await page.getByTestId('ad-delete').click();
    await page.getByTestId('ad-delete-confirm').click();
    await expect.poll(ads).toEqual([]);
    await showAds(page, false);
  });

  test(`ADS-02 a save without a session says so, and nothing typed is lost (${locale})`, async ({ page, context }) => {
    await setPreferences(page, { locale, theme: 'dark' });
    await page.goto('/ads');
    await waitForHydration(page.getByTestId('ad-new'));
    await fill(page, LINK);
    await context.clearCookies({ name: 'admin_session' });
    await page.getByTestId('ad-save').click();
    await expect(page.getByTestId('ad-feedback')).toHaveText(words.session);
    await expect(page.getByTestId('ad-link-url')).toHaveValue(LINK);
    expect(await ads()).toEqual([]);
  });
}
