/**
 * The Ads campaign form in a real browser (wiki AUN-ADS §5): Back after Save draft opens the saved campaign and not
 * an empty form that would make a second one, and a save without a session says so and keeps the words. English and
 * Arabic. The sponsor is invented, and its rows are deleted afterwards.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { STACK_CONTROL_URL, storageStatePath } from './support/env';
import { stackSql } from './support/local-stack';
import { setPreferences, waitForHydration } from './support/ui';

const SEARCH = 'al-ummah-now-search';
const SPONSOR = 'ads_e2e_form';
const PICTURE = `/env/dev/ads/${'e2'.repeat(16)}.jpg`;

test.use({ storageState: storageStatePath('superadmin') });
test.describe.configure({ mode: 'serial' });

const campaigns = () => stackSql<{ id: string; name: string }>(SEARCH, `SELECT id, name FROM ad_campaigns WHERE sponsor_id = '${SPONSOR}'`);

async function clean() {
  const own = `(SELECT id FROM ad_campaigns WHERE sponsor_id = '${SPONSOR}')`;
  await stackSql(SEARCH, `DELETE FROM ad_creatives WHERE campaign_id IN ${own}`);
  await stackSql(SEARCH, `DELETE FROM ad_campaign_revisions WHERE campaign_id IN ${own}`);
  await stackSql(SEARCH, `DELETE FROM ad_campaigns WHERE sponsor_id = '${SPONSOR}'`);
  await stackSql(SEARCH, `DELETE FROM ad_sponsors WHERE id = '${SPONSOR}'`);
}

test.beforeEach(async () => {
  await clean();
  await stackSql(SEARCH, `INSERT INTO ad_sponsors (id, name_en, name_ar, website, kind, created_by, created_at, updated_at) VALUES ('${SPONSOR}', 'Dalw Water Trust (invented)', 'أمانة دلو للمياه (مثال مخترع)', 'https://dalw.example', 'sponsor', 'e2e', '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')`);
  const stored = await fetch(`${STACK_CONTROL_URL}/__fake/images${PICTURE}`, { method: 'PUT', body: 'a picture' });
  expect(stored.ok).toBe(true);
});
test.afterAll(clean);

/** A whole new campaign, as the form keeps it: the stack can't store a picture through the page (it has no Images binding) */
async function write(page: Page, name: string) {
  await page.goto('/ads/new');
  await waitForHydration(page.getByTestId('ad-name'));
  await page.getByTestId('ad-name').fill(name);
  await page.evaluate(([sponsorId, imageKey]) => {
    const key = Object.keys(sessionStorage).find((k) => k.startsWith('aun-admin-ad:'))!;
    const draft = JSON.parse(sessionStorage.getItem(key)!);
    const text = { headline: 'Clean water for 12 villages', body: '', alt: 'A stone well' };
    Object.assign(draft.form, { sponsorId, imageKey, linkUrl: 'https://dalw.example/wells', languages: ['en'], texts: { ...draft.form.texts, en: text }, firstDay: '2099-01-05', lastDay: '2099-02-04' });
    sessionStorage.setItem(key, JSON.stringify(draft));
  }, [SPONSOR, PICTURE]);
  await page.reload();
  await waitForHydration(page.getByTestId('ad-name'));
  await expect(page.getByTestId('ad-unsaved')).toBeVisible();
  await expect(page.getByTestId('ad-name')).toHaveValue(name);
}

for (const locale of ['en', 'ar'] as const) {
  test(`ADS-FORM-01 Save draft, Back, and another save are one campaign (${locale})`, async ({ page }) => {
    await setPreferences(page, { locale, theme: 'dark' });
    await write(page, 'Winter wells');
    await page.getByTestId('ad-save').click();
    await expect(page).toHaveURL(/\/ads\/adk_[0-9a-f]{32}$/);
    await expect(page.getByTestId('ad-heading')).toHaveText('Winter wells');
    const own = new URL(page.url()).pathname;

    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`${own}/edit$`));
    await expect(page.getByTestId('ad-name')).toHaveValue('Winter wells');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Winter wells');
    await expect(page.getByTestId('ad-unsaved')).toHaveCount(0);
    await waitForHydration(page.getByTestId('ad-name'));
    await page.getByTestId('ad-name').fill('Winter wells 2099');
    await page.getByTestId('ad-save').click();
    await expect(page.getByTestId('ad-heading')).toHaveText('Winter wells 2099');
    expect(await campaigns()).toEqual([{ id: own.slice('/ads/'.length), name: 'Winter wells 2099' }]);
  });

  test(`ADS-FORM-02 a save without a session says so, and the words stay (${locale})`, async ({ page, context }) => {
    await setPreferences(page, { locale, theme: 'dark' });
    await write(page, 'Winter wells');
    await context.clearCookies({ name: 'admin_session' });
    await page.getByTestId('ad-save').click();
    await expect(page.getByTestId('ad-feedback')).toHaveText(locale === 'en' ? 'Your session has ended. Sign in again, then retry.' : 'انتهت جلستك. سجّل الدخول من جديد ثم حاول.');
    await expect(page.getByTestId('ad-name')).toHaveValue('Winter wells');
    expect(await campaigns()).toEqual([]);
  });
}
