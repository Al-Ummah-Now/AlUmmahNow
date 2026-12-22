/**
 * Release regression: Home's category chips and "Not interested" (Epic 29.11, #372), en and ar.
 *
 * A new creator's video is put in a category. On Home a viewer picks that category's chip: the URL holds it and
 * the video is listed. From the card's menu they pick "Not interested": the card goes, Undo brings it back;
 * marked again, it is gone on the next page load too, from the server's HTML as well, while its own page still
 * opens. Settings › Not interested suggests it again.
 *
 * - Signed out (en, ar): the list is kept on the device (localStorage, mirrored in the aun_ni cookie the server
 *   sends api-videos as X-Not-Interested).
 * - Signed in (en): the list is the account's (/api/not-interested) and follows a new browser session.
 *
 * Everything is this spec's own, removed by the data scope afterwards.
 */
import { expect, type Browser, type Page } from '@playwright/test';
import { test, ns, type DataScope } from './builders';
import { target } from './targets';
import { apiFetch, gotoSettled, type Locale } from './web-session';
import { watchUrl } from './videos';

// Signs users up through the auth server: traces would hold the password and code
test.use({ trace: 'off' });

const CATEGORY = 'fiqh';
const LOCALES: Locale[] = ['en', 'ar'];
const MENU_ITEM: Record<Locale, string> = { en: 'Not interested', ar: 'لا يهمني' };
const UNDO: Record<Locale, string> = { en: 'Undo', ar: 'تراجع' };

const card = (page: Page, videoId: string) => page.getByTestId('video-grid').locator(`[data-testid="video-card"][data-video-id="${videoId}"]`);
const categoryUrl = (locale: Locale) => `${target().web}/${locale}?category=${CATEGORY}`;

/** A public video in CATEGORY, which the category's list already has */
async function categoryVideo(browser: Browser, ownData: DataScope, prefix: string): Promise<string> {
  const creator = await ownData.createCreator(browser, prefix);
  const channelId = creator.channelIds[0]!;
  const { id } = await ownData.createVideo(creator.user, channelId, { title: `Not interested ${ns()} ${Date.now().toString(36)}` });
  const saved = await apiFetch(creator.user, `/api/videos/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', channelId },
    body: JSON.stringify({ category: CATEGORY }),
  });
  expect(saved.ok, `PUT category answered ${saved.status}`).toBe(true);
  await expect
    .poll(
      async () => {
        const res = await fetch(`${target().api}/api/videos/sections/by-category/${CATEGORY}?limit=15`);
        const body = (await res.json().catch(() => ({}))) as { data?: Array<{ id: string }> };
        return (body.data ?? []).some((v) => v.id === id);
      },
      { timeout: 120000, intervals: [3000] },
    )
    .toBe(true);
  return id;
}

async function openPage(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.context().addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web, sameSite: 'Lax' }]);
}

async function mark(page: Page, locale: Locale, videoId: string): Promise<void> {
  // Beside the card's link, not inside it
  await card(page, videoId).locator('xpath=..').getByTestId('video-card-menu').click();
  const item = page.getByTestId('video-card-not-interested');
  await expect(item).toHaveText(MENU_ITEM[locale]);
  await item.click();
  await expect(card(page, videoId)).toHaveCount(0);
  await expect(page.getByTestId('not-interested-toast')).toBeVisible();
}

async function expectGone(page: Page, locale: Locale, videoId: string): Promise<void> {
  const html = await (await page.context().request.get(categoryUrl(locale))).text();
  expect(html.includes(videoId), 'the server HTML holds the video').toBe(false);
  await gotoSettled(page, categoryUrl(locale));
  await expect(page.getByTestId(`home-chip-${CATEGORY}`)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('video-grid').or(page.getByTestId('home-category-empty'))).toBeVisible({ timeout: 30000 });
  await expect(card(page, videoId)).toHaveCount(0);
}

async function suggestAgain(page: Page, locale: Locale, videoId: string): Promise<void> {
  await gotoSettled(page, `${target().web}/${locale}/settings/not-interested`);
  const row = page.locator(`[data-testid="not-interested-video"][data-id="${videoId}"]`);
  await expect(row).toBeVisible({ timeout: 30000 });
  await row.getByTestId('not-interested-show-again').click();
  await expect(row).toHaveCount(0);
  await gotoSettled(page, categoryUrl(locale));
  await expect(card(page, videoId)).toBeVisible({ timeout: 30000 });
}

test.describe('Release: Home categories and Not interested', () => {
  for (const locale of LOCALES) {
    test(`signed out: a chip lists its category; a marked video leaves Home until it is suggested again (${locale})`, async ({ browser, ownData }) => {
      test.setTimeout(420000);
      const videoId = await categoryVideo(browser, ownData, `ni-${locale}`);
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await openPage(page);
        await gotoSettled(page, `${target().web}/${locale}`);
        await expect(page.getByTestId('home-chip-all')).toHaveAttribute('aria-pressed', 'true');
        const chip = page.getByTestId(`home-chip-${CATEGORY}`);
        // On a narrow row the chip is under More; the link works the same
        if (await chip.isVisible()) await chip.click();
        else await gotoSettled(page, categoryUrl(locale));
        await expect(page).toHaveURL(new RegExp(`[?&]category=${CATEGORY}`));
        await expect(chip).toHaveAttribute('aria-pressed', 'true');
        await expect(card(page, videoId)).toBeVisible({ timeout: 30000 });

        await mark(page, locale, videoId);
        await page.getByTestId('not-interested-toast').getByRole('button', { name: UNDO[locale] }).click();
        await expect(card(page, videoId)).toBeVisible();

        await mark(page, locale, videoId);
        await expectGone(page, locale, videoId);
        // Only suggestions leave it out: its own page still opens
        const watch = await page.goto(watchUrl(videoId, locale));
        expect(watch?.status()).toBe(200);
        await suggestAgain(page, locale, videoId);
      } finally {
        await context.close();
      }
    });
  }

  test('signed in: the list is the account’s and follows a new browser session (en)', async ({ browser, ownData }) => {
    test.setTimeout(420000);
    const videoId = await categoryVideo(browser, ownData, 'ni-acct');
    const first = await browser.newContext();
    let state: Awaited<ReturnType<typeof first.storageState>>;
    try {
      const page = await first.newPage();
      await openPage(page);
      const viewer = await ownData.createUser(page, 'ni-viewer');
      await gotoSettled(page, categoryUrl('en'));
      await expect(card(page, videoId)).toBeVisible({ timeout: 30000 });
      await mark(page, 'en', videoId);
      const saved = await apiFetch(viewer, '/api/not-interested');
      expect(JSON.stringify(await saved.json())).toContain(videoId);
      state = await first.storageState();
    } finally {
      await first.close();
    }

    const second = await browser.newContext({ storageState: { cookies: state.cookies, origins: [] } });
    try {
      const page = await second.newPage();
      await openPage(page);
      await expectGone(page, 'en', videoId);
      await suggestAgain(page, 'en', videoId);
    } finally {
      await second.close();
    }
  });
});
