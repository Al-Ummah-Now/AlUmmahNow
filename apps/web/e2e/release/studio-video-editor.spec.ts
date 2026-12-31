/** The video editor inside Studio (docs/specs/CREATOR-STUDIO.md §4.5). */
import { expect, type Page } from '@playwright/test';
import { join } from 'node:path';
import type { SubtitleMetadata } from '@al-ummah/shared-types';
import { test } from './builders';
import { switchCreatorTier } from './creator-tier';
import { CONTROL } from './media-providers';
import { skipUntilStudioDeployed, studioOwner } from './studio';
import { target } from './targets';
import { expectHydrated, apiFetch } from './web-session';

// Sign-in pages carry the test password: never record them.
test.use({ trace: 'off', video: 'off' });

const SUGGESTION = { en: 'Explanation of the Book of Zakah', ar: 'شرح كتاب الزكاة' };
const PLACEHOLDER = 'Untitled';

test.describe('Release: Studio video editor', () => {
  test.beforeEach(skipUntilStudioDeployed);

  test('gives 404 for a video that is not in this channel', async ({ page }) => {
    const { channelId } = await studioOwner(page, 'rel-studio-editor');
    const res = await page.goto(`${target().web}/en/studio/${channelId}/content/videos/no-such-video/edit`);
    expect(res?.status()).toBe(404);
  });

  for (const locale of ['en', 'ar'] as const) {
    test(`previews a short Arabic caption with a regional language tag (${locale})`, async ({ browser, ownData }, info) => {
      test.setTimeout(150_000);
      const creator = await ownData.createCreator(browser, `studio-caption-preview-${locale}`);
      const channelId = creator.channelIds[0]!;
      const video = await ownData.createVideo(creator.user, channelId, { title: 'درس اليوم' });
      const page = await browser.newPage({ storageState: creator.state, viewport: { width: 1280, height: 900 } });
      try {
        await page.goto(`${target().web}/${locale}/studio/${channelId}/content/videos/${video.id}/edit`);
        const consent = page.getByTestId('consent-banner');
        if (await consent.isVisible()) await consent.getByRole('button', { name: locale === 'ar' ? 'رفض الكل' : 'Reject all' }).click();
        const open = page.getByTestId('subtitle-add');
        await expectHydrated(open);
        await open.click();
        await page.getByTestId('subtitle-language').click();
        await page.getByRole('option', { name: locale === 'ar' ? 'لغة أخرى' : 'Other language' }).click();
        await page.locator('#subtitle-language-tag').fill('ar_EG');
        await page.getByTestId('subtitle-file-input').setInputFiles({
          name: 'lecture.ar_EG.vtt', mimeType: 'text/vtt', buffer: Buffer.from('WEBVTT\n\n00:00.000 --> 00:01.000\nالسلام عليكم'),
        });
        await expect(page.getByRole('dialog').getByText('السلام عليكم', { exact: true })).toBeVisible();
        // A failure names what the dialog still waits for
        await expect(page.getByTestId('subtitle-upload-missing')).toBeHidden();
        await expect(page.getByTestId('subtitle-upload-submit')).toBeEnabled();
        await page.screenshot({ path: info.outputPath(`caption-preview-${locale}.png`), animations: 'disabled' });
      } finally {
        await page.close();
      }
    });

    test(`explains why an existing caption track cannot suggest a title (${locale})`, async ({ browser, ownData }) => {
      test.setTimeout(150_000);
      const creator = await ownData.createCreator(browser, `studio-caption-error-${locale}`);
      await switchCreatorTier(creator.user, 'unlimited');
      const channelId = creator.channelIds[0]!;
      const video = await ownData.createVideo(creator.user, channelId, { title: PLACEHOLDER });
      const stored = `${CONTROL}/__stack/r2/subtitles/${video.id}`;
      const vtt = 'WEBVTT\n\n00:00:00.000 --> 00:00:03.000\n<c></c>\n';
      const uploadedAt = new Date().toISOString();
      const metadata: SubtitleMetadata = {
        videoId: video.id, dateCreated: uploadedAt, dateModified: uploadedAt,
        tracks: [{
          id: crypto.randomUUID(), language: 'ar', label: 'العربية', kind: 'subtitles', status: 'ready', origin: 'upload',
          uploadedBy: creator.user.userId, uploadedAt, format: 'vtt', fileSize: Buffer.byteLength(vtt),
          url: `${target().api}/api/videos/${video.id}/subtitles/ar.vtt`,
        }],
      };
      const meta = await fetch(`${stored}/metadata.json`, { method: 'PUT', body: JSON.stringify(metadata) });
      expect(meta.ok, await meta.text()).toBe(true);
      const track = await fetch(`${stored}/ar.vtt`, { method: 'PUT', body: vtt });
      expect(track.ok, await track.text()).toBe(true);

      const context = await browser.newContext({ storageState: creator.state, colorScheme: 'dark', viewport: { width: 1280, height: 900 } });
      try {
        const page = await context.newPage();
        await page.goto(`${target().web}/${locale}/studio/${channelId}/content/videos/${video.id}/edit`);
        const consent = page.getByTestId('consent-banner');
        if (await consent.isVisible()) {
          await consent.getByRole('button', { name: locale === 'ar' ? 'رفض الكل' : 'Reject all' }).click();
        }
        const review = page.getByTestId('caption-title-review');
        const suggest = review.getByRole('button', { name: locale === 'ar' ? 'اقتراح عنوان من الترجمات النصية' : 'Suggest a title from the captions' });
        await expectHydrated(suggest);
        await suggest.click();
        await expect(review.getByRole('status')).toHaveText(locale === 'ar'
          ? 'لا تتضمن الترجمات النصية كلامًا كافيًا لاقتراح عنوان. عدّل الترجمات النصية أو أدخل عنوانًا.'
          : 'The captions don’t contain enough speech to suggest a title. Edit the captions or enter a title.');
      } finally {
        await context.close();
      }
    });

    test(`shows a saved title in its own language field and keeps edit actions in view (${locale})`, async ({ browser, ownData }) => {
      test.setTimeout(150_000);
      const creator = await ownData.createCreator(browser, `studio-edit-${locale}`);
      const channelId = creator.channelIds[0]!;
      const video = await ownData.createVideo(creator.user, channelId, { title: PLACEHOLDER });
      const stored = `${CONTROL}/__stack/r2/subtitles/${video.id}/title-suggestion.json`;
      const seed = await fetch(stored, { method: 'PUT', body: JSON.stringify({ suggestion: SUGGESTION }) });
      expect(seed.ok, await seed.text()).toBe(true);

      const phone = locale === 'ar';
      const context = await browser.newContext({
        storageState: creator.state,
        colorScheme: 'dark',
        viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 },
        // Firefox does not support mobile emulation, but still renders the phone layout at its viewport.
        isMobile: phone && browser.browserType().name() !== 'firefox',
        hasTouch: phone,
      });
      const page = await context.newPage();
      const list = `${target().web}/${locale}/studio/${channelId}/content/videos`;
      const row = page.getByTestId('studio-video-row').filter({ has: page.getByTestId('studio-video-title').filter({ hasText: PLACEHOLDER }) });
      const save = page.getByTestId('video-edit-save');
      const back = page.getByTestId('video-edit-cancel');
      const title = page.getByTestId('video-edit-title-en');
      const review = page.getByTestId('caption-title-review');
      const playlistLabel = locale === 'ar' ? 'إضافة إلى قائمة تشغيل' : 'Add to playlist';
      try {
        await page.goto(list);
        const consent = page.getByTestId('consent-banner');
        if (await consent.isVisible()) {
          await consent.getByRole('button', { name: locale === 'ar' ? 'رفض الكل' : 'Reject all' }).click();
        }
        await expect(consent).toBeHidden();
        await expect(row.getByTestId('studio-title-ready')).toBeVisible();
        const openEditor = async () => {
          const edit = row.getByTestId('studio-video-title');
          await expectHydrated(edit);
          await edit.click();
          await expect(save).toBeInViewport();
        };
        await openEditor();
        await expect(page.locator('header.aun-header')).toBeVisible();
        for (const id of ['studio-rail', 'studio-open-menu', 'studio-tabs', 'studio-upload', 'header-upload', 'tab-upload', 'side-nav', 'nav-more-tab']) {
          await expect(page.getByTestId(id)).toHaveCount(0);
        }
        await expect(page.getByTestId('share-kit-en')).toBeAttached();
        const pageWidth = await page.evaluate(() => ({
          viewport: document.documentElement.clientWidth,
          content: document.documentElement.scrollWidth,
        }));
        expect(pageWidth.content).toBeLessThanOrEqual(pageWidth.viewport);
        await expect(save).toBeDisabled();
        await expect(title).toHaveValue(PLACEHOLDER);
        await expect(page.getByTestId('video-edit-title-ar')).toHaveValue('');
        for (const language of ['en', 'ar'] as const) {
          const field = page.getByTestId(`video-edit-title-pair-${language}`);
          await expect(field.getByTestId(`video-edit-title-${language}`)).toHaveAttribute('lang', language);
          await expect(field.getByTestId(`caption-title-suggestion-${language}`)).toHaveText(SUGGESTION[language]);
        }
        await expect(review.getByRole('button')).toHaveCount(2);
        const playlist = page.getByRole('button', { name: playlistLabel });
        await expect(page.getByTestId('studio-edit-actions').getByRole('button', { name: playlistLabel })).toHaveCount(0);
        await playlist.scrollIntoViewIfNeeded();
        await expect(save).toBeInViewport();
        const saveOnScreen = await save.evaluate((button) => {
          const rect = button.getBoundingClientRect();
          const viewport = window.visualViewport;
          return !viewport || (rect.top >= viewport.offsetTop && rect.bottom <= viewport.offsetTop + viewport.height);
        });
        expect(saveOnScreen).toBe(true);
        await playlist.click();
        await expect(page.getByRole('dialog', { name: playlistLabel })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog', { name: playlistLabel })).toBeHidden();

        await title.fill('A title written by the creator');
        await expect(review).toBeHidden();
        await expect(page.getByTestId('studio-edit-actions').getByTestId('video-edit-unsaved')).toBeVisible();
        await expect(save).toBeEnabled();
        await page.getByTestId('studio-video-editor').getByRole('link', { name: locale === 'ar' ? 'التحليلات' : 'Analytics' }).click();
        await expect(page.getByTestId('leave-guard')).toBeVisible();
        await page.getByTestId('leave-guard-cancel').click();
        await expect(title).toHaveValue('A title written by the creator');
        if (await page.evaluate(() => 'navigation' in window)) {
          await page.evaluate(() => window.history.back());
          await expect(page.getByTestId('leave-guard')).toBeVisible();
          await page.getByTestId('leave-guard-cancel').click();
          await expect(title).toHaveValue('A title written by the creator');
        }
        await back.click();
        await expect(page.getByTestId('video-edit-discard')).toBeVisible();
        await page.getByTestId('video-edit-discard-cancel').click();
        await expect(title).toHaveValue('A title written by the creator');
        await title.fill(PLACEHOLDER);

        await review.getByRole('button', { name: locale === 'ar' ? 'قبول العنوان' : 'Accept title' }).click();
        await expect(title).toHaveValue(SUGGESTION.en);
        await expect(page.getByTestId('video-edit-title-ar')).toHaveValue(SUGGESTION.ar);
        await back.click();
        await page.getByTestId('video-edit-discard-confirm').click();
        await expect(page).toHaveURL(list);

        await openEditor();
        await expect(title).toHaveValue(PLACEHOLDER);
        await review.getByRole('button', { name: locale === 'ar' ? 'تجاهل الاقتراح' : 'Dismiss suggestion' }).click();
        await expect(review).toBeHidden();
        await back.click();
        await expect(page).toHaveURL(list);
        await expect(row.getByTestId('studio-title-ready')).toHaveCount(0);
        await page.reload();
        await expect(row).toBeVisible();
        await expect(row.getByTestId('studio-title-ready')).toHaveCount(0);
        await openEditor();
        await expect(review).toHaveCount(0);
        await expect(title).toHaveValue(PLACEHOLDER);
        const savedTitle = locale === 'ar' ? 'عنوان كتبه صاحب القناة' : 'A title from the channel owner';
        await page.getByTestId(`video-edit-title-${locale}`).fill(savedTitle);
        await expect(save).toBeEnabled();
        await save.click();
        await expect(page).toHaveURL(list);
        await expect(page.getByTestId('studio-video-title').filter({ hasText: savedTitle })).toBeVisible();

        // Upload remains a separate flow with its own dropzone and Studio return.
        await page.goto(`${target().web}/${locale}/upload?channel=${channelId}`);
        await expect(page.getByTestId('upload-dropzone')).toBeVisible();
        await expect(page.getByTestId('studio-edit-actions')).toHaveCount(0);
      } finally {
        await context.close();
        await fetch(stored, { method: 'DELETE' });
      }
    });
  }
});

async function expectPreviewPlays(page: Page) {
  const preview = page.getByTestId('video-edit-preview');
  const media = preview.locator('video');
  await preview.locator('.vjs-big-play-button').click();
  await expect.poll(() => media.evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThanOrEqual(2);
  await expect.poll(() => media.evaluate((el: HTMLVideoElement) => el.duration)).toBeGreaterThan(0);
  await expect.poll(() => media.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeGreaterThan(0.25);
  await expect(preview.locator('.vjs-duration-display')).toContainText(/[1-9١-٩]/);
}

test('plays the Studio edit preview for public, private and Short uploads in English and Arabic', async ({ browser, ownData }, info) => {
  const creator = await ownData.createCreator(browser, 'studio-edit-playback');
  const channelId = creator.channelIds[0]!;
  const clips = [
    { clip: 'landscape40', title: 'Public video' },
    { clip: 'landscape40', title: 'Private video', isPublic: false },
    { clip: 'vertical', title: 'Short' },
  ] as const;
  const videos = [];
  for (const clip of clips) {
    const video = await ownData.createVideo(creator.user, channelId, { ...clip, waitReady: false });
    await expect.poll(async () => {
      const res = await apiFetch(creator.user, `/api/videos/${video.id}/upload-status`, { headers: { channelId } });
      return (await res.json()).result?.status;
    }).toBe('ready');
    videos.push(video);
  }
  const pending = await ownData.initiateVideo(creator.user, channelId, { title: 'Pending upload', size: 100000, isPublic: false });

  const context = await browser.newContext({
    storageState: creator.state,
    colorScheme: 'dark',
    viewport: { width: 1440, height: 1000 },
  });
  try {
    await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web }]);
    const page = await context.newPage();
    const reviewPath = info.project.name === 'chrome' ? process.env.STUDIO_PREVIEW_REVIEW_PATH : undefined;
    for (const locale of ['en', 'ar'] as const) {
      const edit = (id: string) => `${target().web}/${locale}/studio/${channelId}/content/videos/${id}/edit`;
      await page.setViewportSize({ width: 1440, height: 1000 });
      for (const video of videos) {
        await page.goto(edit(video.id));
        await expectPreviewPlays(page);
        if (reviewPath && video === videos[0]) {
          await expect(page.locator('html')).toHaveClass(/\bdark\b/);
          await page.getByTestId('video-edit-preview').evaluate((element) => element.scrollIntoView({ block: 'center' }));
          await page.screenshot({ path: join(reviewPath, `${locale}-desktop.png`), animations: 'disabled' });
          await page.setViewportSize({ width: 390, height: 844 });
          await page.goto(edit(video.id));
          await expectPreviewPlays(page);
          await page.getByTestId('video-edit-preview').evaluate((element) => element.scrollIntoView({ block: 'center' }));
          await page.screenshot({ path: join(reviewPath, `${locale}-phone.png`), animations: 'disabled' });
          await page.setViewportSize({ width: 1440, height: 1000 });
        }
      }
      await page.goto(edit(pending.id));
      const preview = page.getByTestId('video-edit-preview');
      await expect(preview.getByRole('status')).toBeVisible();
      await expect(preview.locator('video')).toHaveCount(0);
    }
  } finally {
    await context.close();
  }
});
