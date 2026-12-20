import { expect } from '@playwright/test';
import { test } from './builders';
import { CONTROL } from './media-providers';
import { addTitleSuggestionFilter, removeTitleSuggestionFilter, skipUntilStudioDeployed, studioAction } from './studio';
import { target } from './targets';
import { apiFetch } from './web-session';

test.use({ trace: 'off', video: 'off' });

const pair = { en: 'Explanation of the Book of Zakah', ar: 'شرح كتاب الزكاة' };
const hand = { en: 'A lesson chosen by the creator', ar: 'درس اختاره صاحب القناة' };
const missing = { en: 'A video without a suggestion', ar: 'مرئي بلا عنوان مقترح' };
const placeholder = { en: 'Untitled', ar: 'بدون عنوان' };

test.describe('Studio bulk caption titles', () => {
  test.beforeEach(skipUntilStudioDeployed);

  for (const [locale, device] of [['en', 'desktop'], ['en', 'phone'], ['ar', 'desktop'], ['ar', 'phone']] as const) {
    test(`previews and replaces only approved suggestions, then undoes one title (${locale}, ${device})`, async ({ browser, ownData }) => {
      test.setTimeout(180_000);
      const creator = await ownData.createCreator(browser, 'study-circle');
      const channelId = creator.channelIds[0]!;
      const titlesByVideo = [placeholder, hand, missing];
      const uploads = await Promise.allSettled(titlesByVideo.map(({ en }) => ownData.createVideo(creator.user, channelId, { title: en })));
      const videos = uploads.map((upload) => {
        if (upload.status === 'rejected') throw upload.reason;
        return upload.value;
      });
      for (const [index, video] of videos.entries()) {
        const response = await apiFetch(creator.user, `/api/videos/${video.id}`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json', channelId }, body: JSON.stringify({ titleLocalized: titlesByVideo[index] }),
        });
        expect(response.ok, await response.clone().text()).toBe(true);
      }
      for (const video of videos.slice(0, 2)) {
        const url = `${CONTROL}/__stack/r2/subtitles/${video.id}/title-suggestion.json`;
        const response = await fetch(url, { method: 'PUT', body: JSON.stringify({ suggestion: pair }) });
        expect(response.ok, await response.clone().text()).toBe(true);
        ownData.onCleanup('saved title suggestion', () => fetch(url, { method: 'DELETE' }));
      }
      const phone = device === 'phone';
      const context = await browser.newContext({
        storageState: creator.state,
        colorScheme: 'dark',
        viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 960 },
        isMobile: phone && browser.browserType().name() !== 'firefox',
        hasTouch: phone,
      });
      try {
        const page = await context.newPage();
        await page.goto(`${target().web}/${locale}/studio/${channelId}/content/videos`);
        const consent = page.getByTestId('consent-banner');
        if (await consent.isVisible()) await consent.getByRole('button', { name: locale === 'ar' ? 'رفض الكل' : 'Reject all' }).click();
        await expect(consent).toBeHidden();
        const row = (title: string) => page.getByTestId('studio-video-row').filter({ has: page.getByTestId('studio-video-title').filter({ hasText: title }) });
        await expect(row(placeholder[locale]).getByTestId('studio-title-ready')).toBeVisible();
        await expect(row(hand[locale]).getByTestId('studio-title-ready')).toBeVisible();
        await addTitleSuggestionFilter(page);
        await expect(page).toHaveURL(/hasTitleSuggestion=true/);
        await expect(page.getByTestId('studio-video-row')).toHaveCount(2);
        await page.getByTestId('studio-select-caption-titles').click();
        const bar = page.getByTestId('studio-bulk-bar');
        await expect(bar).toContainText(locale === 'ar' ? '٢' : '2');
        await removeTitleSuggestionFilter(page);
        await expect(row(missing[locale])).toBeVisible();
        await expect(bar.getByTestId('studio-selected-count')).toBeHidden();
        for (const title of [placeholder[locale], hand[locale], missing[locale]]) await row(title).getByRole('checkbox').check();
        await expect(bar).toContainText(locale === 'ar' ? '٣' : '3');

        await studioAction(page, 'studio-bulk-caption-titles');
        const dialog = page.getByTestId('studio-caption-titles-dialog');
        const previews = dialog.getByTestId('studio-caption-titles-preview-row');
        await expect(previews).toHaveCount(2);
        const handSet = previews.filter({ has: page.getByTestId('studio-caption-titles-hand-set') });
        await expect(handSet.getByRole('checkbox')).not.toBeChecked();
        const approved = previews.filter({ has: page.getByRole('heading', { name: placeholder[locale], exact: true }) });
        await expect(approved.getByRole('checkbox')).toBeChecked();
        for (const [preview, titles] of [[approved, placeholder], [handSet, hand]] as const) {
          await expect(preview.getByRole('heading', { name: titles[locale], exact: true })).toBeInViewport({ ratio: 1 });
          for (const lang of ['en', 'ar'] as const) {
            const language = preview.locator(`[data-language="${lang}"]`);
            for (const title of [titles[lang], pair[lang]]) {
              await expect(language.getByRole('cell', { name: title, exact: true })).toBeInViewport({ ratio: 1 });
            }
          }
        }
        const confirm = dialog.getByTestId('studio-caption-titles-confirm');
        await expect(confirm).toBeInViewport({ ratio: 1 });
        if (phone) {
          await page.setViewportSize({ width: 320, height: 568 });
          // setViewportSize can return before the page is laid out at the new size. At 390x844 every
          // preview cell is already on screen, so a scroll made then does nothing, and the dialog
          // shrinks afterwards with the list still at the top (CI: ratio 0.29, then 0). Wait until the
          // dialog fits the small screen, and is no longer taller than it, before scrolling.
          await expect.poll(() => dialog.evaluate((element) => {
            const box = element.getBoundingClientRect();
            return { width: innerWidth, height: innerHeight, fits: box.top >= 0 && box.bottom <= innerHeight };
          })).toEqual({ width: 320, height: 568, fits: true });
          const lastTitle = previews.last().locator('[data-language="ar"]').getByRole('cell', { name: pair.ar, exact: true });
          await lastTitle.scrollIntoViewIfNeeded();
          await expect(lastTitle).toBeInViewport({ ratio: 1 });
          await expect(confirm).toBeInViewport({ ratio: 1 });
          await page.setViewportSize({ width: 390, height: 844 });
        }
        await confirm.click();
        const result = dialog.getByTestId('studio-caption-titles-result');
        await expect(result).toContainText(locale === 'ar' ? 'استُبدل ١' : '1 replaced', { timeout: 45000 });
        await expect(result).toContainText(locale === 'ar' ? '١ بلا عنوان مقترح' : '1 had no suggestion');
        await dialog.getByRole('button', { name: locale === 'ar' ? 'تم' : 'Done', exact: true }).click();
        await expect(dialog).toHaveCount(0);
        await expect(row(pair[locale]).getByTestId('studio-title-ready')).toHaveCount(0);
        await expect(row(pair[locale])).toBeVisible();
        await expect(row(hand[locale]).getByTestId('studio-title-ready')).toBeVisible();
        await page.getByTestId('studio-caption-titles-history').click();
        await dialog.getByRole('button', { name: locale === 'ar' ? 'نتائج المرئيات' : 'Video results' }).click();
        await dialog.getByRole('button', { name: locale === 'ar' ? 'التراجع عن استبدال هذا العنوان' : 'Undo this title replacement' }).click();
        await expect(dialog.getByText(locale === 'ar' ? 'أُعيد العنوان السابق' : 'Previous title restored')).toBeVisible();
        await dialog.getByRole('button', { name: locale === 'ar' ? 'تم' : 'Done', exact: true }).click();
        await expect(row(placeholder[locale])).toBeVisible();
        await expect(row(placeholder[locale]).getByTestId('studio-title-ready')).toHaveCount(0);
      } finally {
        await context.close();
      }
    });
  }
});
