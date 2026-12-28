/**
 * Studio's Transcribe action (wiki AUN-CAPTIONS §5.1) with nothing selected: the preview says how many
 * videos will be transcribed and how many already have captions, lists the one that doesn't fit in the owner's minutes, and confirming starts
 * one run whose per-video states and Retry show in the same dialog. Own data: a creator, a 30-minute
 * grant and four uploads. The stack has no audio extraction container, so the caption jobs stop before
 * speech to text: the spec settles them in D1 the way the processor would.
 */
import { expect } from '@playwright/test';
import { test } from './builders';
import { CONTROL } from './media-providers';
import { skipUntilStudioDeployed, studioAction } from './studio';
import { target } from './targets';
import { apiFetch } from './web-session';

test.use({ trace: 'off', video: 'off' });

const TITLES = {
  captioned: { en: 'Friday reminder with captions', ar: 'تذكير الجمعة مع الترجمة' },
  first: { en: 'Morning remembrances', ar: 'أذكار الصباح' },
  second: { en: 'Visiting the sick', ar: 'زيارة المريض' },
  long: { en: 'Full recording of the community day', ar: 'التسجيل الكامل ليوم المجتمع' },
};
const GRANT_MINUTES = 30;
const LONG_MINUTES = 95;

async function sql(query: string): Promise<void> {
  const response = await fetch(`${CONTROL}/__stack/d1/al-ummah-now-search`, { method: 'POST', body: query });
  expect(response.ok, await response.clone().text()).toBe(true);
}

test.describe('Studio bulk transcription', () => {
  test.beforeEach(skipUntilStudioDeployed);

  for (const [locale, device] of [['en', 'desktop'], ['ar', 'phone']] as const) {
    test(`previews, starts one run, follows it and retries what failed (${locale}, ${device})`, async ({ browser, ownData }) => {
      test.setTimeout(240_000);
      const creator = await ownData.createCreator(browser, 'bulk-transcribe');
      const channelId = creator.channelIds[0]!;
      const grant = `e2e-${channelId}`.replace(/[^A-Za-z0-9-]/g, '');
      const owner = creator.user.userId.replace(/[^A-Za-z0-9_:-]/g, '');
      ownData.onCleanup('caption minutes', () => sql(`DELETE FROM caption_minute_grants WHERE id = '${grant}'`));
      await sql(`INSERT INTO caption_minute_grants (id, user_id, minutes, scope, reason, created_by, created_at) VALUES ('${grant}', '${owner}', ${GRANT_MINUTES}, 'until_used', 'E2E', '${owner}', '${new Date().toISOString()}')`);

      const ids: Record<string, string> = {};
      for (const [key, titles] of Object.entries(TITLES)) {
        const video = await ownData.createVideo(creator.user, channelId, { title: titles.en, clip: 'landscape40', subtitles: key === 'captioned' });
        ids[key] = video.id;
        const renamed = await apiFetch(creator.user, `/api/videos/${video.id}`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json', channelId }, body: JSON.stringify({ titleLocalized: titles }),
        });
        expect(renamed.ok, await renamed.clone().text()).toBe(true);
      }
      // The long one: only its stored length matters here
      const record = `${CONTROL}/__stack/r2/videos/${encodeURIComponent(ids.long!)}`;
      const stored = (await (await fetch(record)).json()) as Record<string, unknown>;
      expect((await fetch(record, { method: 'PUT', body: JSON.stringify({ ...stored, duration: LONG_MINUTES * 60 }) })).ok).toBe(true);
      const ask = async (body: Record<string, unknown>) => {
        const response = await apiFetch(creator.user, '/api/videos/bulk/transcribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channelId, ...body }) });
        return (await response.json()) as { result?: { preview?: { items: { videoId: string; minutes: number }[] }; run?: { counts: Record<string, number> } } };
      };
      await expect.poll(async () => (await ask({ action: 'preview' })).result?.preview?.items.map((item) => item.videoId).sort(), { timeout: 45_000 })
        .toEqual([ids.first, ids.second, ids.long].sort());

      const phone = device === 'phone';
      const ar = locale === 'ar';
      const context = await browser.newContext({
        storageState: creator.state,
        colorScheme: 'dark',
        viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 960 },
        isMobile: phone && browser.browserType().name() !== 'firefox',
        hasTouch: phone,
      });
      try {
        await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web, sameSite: 'Lax' }]);
        const page = await context.newPage();
        await page.goto(`${target().web}/${locale}/studio/${channelId}/content/videos`);
        await studioAction(page, 'studio-transcribe');
        const dialog = page.getByTestId('studio-transcribe-dialog');
        await expect(dialog.getByTestId('studio-transcribe-count')).toHaveText(ar ? 'سيُفرَّغ مرئيان، لمرئي واحد ترجمة نصية بالفعل' : '2 videos will be transcribed · 1 already has captions');
        await expect(dialog.getByTestId('studio-transcribe-left')).toContainText(ar ? '٣٠' : '30');
        const skipped = dialog.getByTestId('studio-transcribe-skipped').getByRole('listitem');
        await expect(skipped).toHaveCount(1);
        await expect(skipped).toContainText(TITLES.long[locale]);
        await expect(skipped).toContainText(ar ? '٩٥ دقيقة' : '95 minutes');
        await expect(dialog.getByTestId('studio-transcribe-language')).toHaveValue('auto');
        const confirm = dialog.getByTestId('studio-transcribe-confirm');
        await expect(confirm).toBeInViewport({ ratio: 1 });
        await expect(confirm).toHaveText(ar ? 'تفريغ مرئيين' : 'Transcribe 2 videos');
        await confirm.click();

        const progress = dialog.getByTestId('studio-transcribe-progress');
        await expect(progress).toBeVisible();
        // Both videos that fit have their own caption job; the long one is recorded as skipped
        await expect.poll(async () => {
          const counts = (await ask({ action: 'status' })).result?.run?.counts;
          return counts && [counts.no_minutes, counts.waiting, counts.queued! + counts.running!];
        }, { timeout: 45_000 }).toEqual([1, 0, 2]);
        await sql(`UPDATE caption_jobs SET status = 'ready', language = 'ar' WHERE video_id = '${ids.first}'; UPDATE caption_jobs SET status = 'failed', error = 'audio_unavailable' WHERE video_id = '${ids.second}'`);
        const item = (state: string) => dialog.locator(`[data-testid="studio-transcribe-item"][data-state="${state}"]`);
        await expect(item('ready')).toContainText(TITLES.first[locale], { timeout: 20_000 });
        await expect(item('no_minutes')).toContainText(TITLES.long[locale]);
        await expect(item('failed')).toContainText(TITLES.second[locale]);
        await expect(progress).toContainText(ar ? 'انتهى ٣ من ٣' : '3 of 3 finished');
        await expect(dialog.getByTestId('studio-transcribe-counts')).toContainText(ar ? 'تُخطّي ١ (الدقائق لا تكفي)' : 'Skipped 1 (not enough minutes)');
        await expect(item('ready').getByRole('link')).toHaveAttribute('href', `/${locale}/studio/${channelId}/content/videos/${ids.first}/edit`);

        await dialog.getByTestId('studio-transcribe-retry').click();
        await expect(progress).toContainText(ar ? 'انتهى ٢ من ٣' : '2 of 3 finished');
        await expect(dialog.getByTestId('studio-transcribe-retry')).toHaveCount(0);
        // Closing and coming back (the link a video's Subtitles section has) opens the run at work
        await page.goto(`${target().web}/${locale}/studio/${channelId}/content/videos?transcribe=1`);
        await expect(progress).toContainText(ar ? 'انتهى ٢ من ٣' : '2 of 3 finished');
        // A selection, or one row's menu, covers only those videos
        await sql(`UPDATE caption_jobs SET status = 'cancelled' WHERE video_id = '${ids.second}'`);
        await page.goto(`${target().web}/${locale}/studio/${channelId}/content/videos`);
        const row = (title: string) => page.getByTestId('studio-video-row').filter({ has: page.getByTestId('studio-video-title').filter({ hasText: title }) });
        // Every button is a full touch target, and selecting doesn't move the list
        const bar = page.getByTestId('studio-bulk-bar');
        await expect(bar).toBeVisible();
        const height = (await bar.boundingBox())!.height;
        for (const title of [TITLES.second[locale], TITLES.captioned[locale]]) await row(title).getByRole('checkbox').check();
        await expect(page.getByTestId('studio-selected-count')).toBeVisible();
        expect((await bar.boundingBox())!.height).toBe(height);
        for (const button of await bar.getByRole('button').all()) expect(await button.boundingBox()).toMatchObject({ width: 44, height: 44 });
        await studioAction(page, 'studio-transcribe');
        // Picked by hand: the one with captions gets a new version beside them
        await expect(dialog.getByTestId('studio-transcribe-count')).toHaveText(ar ? 'سيُفرَّغ مرئيان' : '2 videos will be transcribed');
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
        await row(TITLES.second[locale]).getByTestId('studio-video-actions').click();
        await page.getByTestId('studio-video-action-transcribe').click();
        await expect(dialog.getByTestId('studio-transcribe-count')).toHaveText(ar ? 'سيُفرَّغ مرئي واحد' : '1 video will be transcribed');
      } finally {
        await context.close();
      }
    });
  }
});
