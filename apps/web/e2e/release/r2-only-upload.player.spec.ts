/**
 * Media providers (docs/media-delivery/PROVIDERS.md §Ingest): with Bunny off for a channel's uploads,
 * an upload on /upload goes to our own TUS target (the originals bucket), the R2 transcode makes it
 * ready and published, and the watch page plays it from the media host. Bunny never hears of it.
 *
 * Local stack only: the transcoder Container and the media Worker are not in the stack, so the stack's
 * fake media pipeline (scripts/local-stack/fake-external.ts, POST /__fake/media/transcode/<id>) sends
 * the job events a real transcode sends and serves the player fixture on media.local-stack.test.
 * The real transcode and /priv/ edge are covered on stage by media-delivery.spec.ts.
 *
 * The R2-only rule is this spec's channel override only (the rest of the stack keeps the defaults),
 * set through the same internal route admin-api's Delivery settings call, and removed afterwards.
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { target } from './targets';
import { apiFetch, createProfile, signUpOnWeb } from './web-session';
import { grantCreatorTier } from './creator-tier';
import { onLocalStack } from './builders';
import { belowSave, saveFrames } from './save-ends-page-rule';
import { playFor, watchUrl } from './videos';
import { CONTROL, MEDIA_HOST, createChannelInMenu, freshClip, readSettings, removeChannelOverride, setChannelOverride, uniqueName } from './media-providers';

test.use({ trace: 'off', video: 'off' });

/** Review frames of the finished upload: the folder, and the language the upload page is opened in */
const SHOTS = process.env.SAVE_ENDS_PAGE_REVIEW_SHOTS;
const UPLOAD_LOCALE = SHOTS && process.env.SAVE_ENDS_PAGE_REVIEW_LOCALE === 'ar' ? 'ar' : 'en';

test.describe('Media providers: an R2-only upload', () => {
  test.skip(!onLocalStack(), 'local stack only (its fake media pipeline); stage runs the real transcode in media-delivery.spec.ts');

  for (const portrait of [false, true]) {
    const name = portrait
      ? 'shows portrait thumbnail choices on upload and in Studio, and saves the selected frame'
      : 'uploads through our own target, turns ready and plays from R2 on Watch and in Studio';
    test(name, async ({ page }) => {
      test.setTimeout(6 * 60_000);
      const user = await signUpOnWeb(page, 'rel-r2-only');
      await createProfile(user);
      await grantCreatorTier(user);
      const channelId = await createChannelInMenu(page, user, uniqueName('Release E2E R2 only channel'));
      const title = uniqueName('Release E2E R2 only');

      let videoId = '';
      const clip = freshClip(portrait ? 'e2e-sample-vertical.mp4' : undefined);
      try {
        // This channel only: uploads to R2 alone, played from R2 first
        await setChannelOverride(channelId, { ingest: ['r2'], strategy: 'priority', order: ['r2', 'bunny'], note: 'e2e r2-only' });

        await page.goto(`${target().web}/${UPLOAD_LOCALE}/upload?channel=${encodeURIComponent(channelId)}`);
        await expect(page.getByTestId('upload-dropzone')).toBeVisible({ timeout: 30000 });
        await page.getByTestId('upload-file-input').setInputFiles(clip);
        await expect(page.getByTestId('upload-details')).toBeVisible();
        await page.getByTestId('upload-title-en').fill(title);
        await page.getByTestId('upload-submit').click();
        await expect(page.getByTestId('upload-success')).toBeVisible({ timeout: 150000 });
        if (portrait && UPLOAD_LOCALE === 'en') await expect(page.getByText('Thumbnail choices will appear when this video finishes processing.')).toBeVisible();

        await expect
          .poll(async () => {
            const body = (await (await apiFetch(user, `/api/channels/${channelId}/videos?limit=100`)).json().catch(() => ({}))) as { data?: Array<{ id: string; title: string }> };
            videoId = body.data?.find((v) => v.title === title)?.id ?? '';
            return videoId;
          }, { message: 'the owner\'s channel list has the upload', timeout: 60000 })
          .not.toBe('');

        // The rule the upload was made under was still in place (another worker's settings write
        // dropped it once: run 49757207342)
        expect((await readSettings()).channels?.[channelId], 'this spec\'s R2-only override is still set').toMatchObject({ ingest: ['r2'] });

        // Bunny never got a video for it
        const fakeBunny = (await (await fetch(`${CONTROL}/__fake/bunny/videos`)).json()) as Array<{ title: string }>;
        expect(fakeBunny.filter((v) => v.title.includes(title)), 'no Bunny video for an R2-only upload').toEqual([]);

        // Not visible to a visitor before it is ready
        expect((await fetch(`${target().api}/api/videos/${videoId}`)).status, 'a visitor cannot open it before it is ready').not.toBe(200);

        // The R2 transcode (the stack's fake pipeline sends the job events)
        const transcoded = await fetch(`${CONTROL}/__fake/media/transcode/${videoId}${portrait ? '?outcome=portrait-choices' : ''}`, { method: 'POST' });
        expect(transcoded.ok, `fake transcode: ${await transcoded.text()}`).toBe(true);

        // Ready and published, playable from R2, with R2's own frame
        let view: { uploadStatus?: string; playUrl?: string; thumbnailUrl?: string; thumbnailChoices?: string[]; contentUrl?: string; delivery?: { source?: string }; sources?: Array<{ provider: string; src: string }> } = {};
        await expect
          .poll(async () => {
            const res = await fetch(`${target().api}/api/videos/${videoId}`);
            const body = res.ok ? ((await res.json()) as { result?: typeof view } & typeof view) : null;
            view = body ? body.result ?? body : {};
            return view.uploadStatus ?? `HTTP ${res.status}`;
          }, { message: 'the video turns ready for a visitor', timeout: 60000 })
          .toBe('ready');
        expect(view.delivery?.source).toBe('r2');
        expect(view.sources?.map((s) => s.provider)).toEqual(['r2']);
        expect(new URL(view.playUrl!).host).toBe(MEDIA_HOST);
        expect(new URL(view.thumbnailUrl!).host).toBe(MEDIA_HOST);
        const contentUrl = new URL(view.contentUrl ?? '');
        expect(contentUrl.protocol, 'public R2 video exposes https contentUrl').toBe('https:');
        expect(contentUrl.host, 'public R2 video exposes media host contentUrl').toBe(MEDIA_HOST);
        const contentParts = contentUrl.pathname.split('/').filter(Boolean);
        expect(contentParts.length, 'public R2 video exposes /pub/<videoId>/<rev>/video.mp4').toBe(4);
        expect(contentParts[0]).toBe('pub');
        expect(contentParts[1]).toBe(videoId);
        expect(contentParts[2]).toBeTruthy();
        expect(contentParts[3]).toBe('video.mp4');
        // Our API only: no provider internals in the view
        for (const field of ['r2', 'media', 'bunnyLibraryId', 'tusUpload']) expect(view, field).not.toHaveProperty(field);
        if (!portrait) {
          // The watch page's ?card=player variant (what Share to X posts) emits the X player card with the
          // direct MP4 as twitter:player:stream + content_type=video/mp4; the plain URL keeps the large card
          const plainHtml = await (await fetch(watchUrl(videoId), { cache: 'no-store' })).text();
          expect(plainHtml).toContain('<meta name="twitter:card" content="summary_large_image"');
          const xUrl = new URL(watchUrl(videoId));
          xUrl.searchParams.set('card', 'player');
          const watchHtml = await (await fetch(xUrl, { cache: 'no-store' })).text();
          const webOrigin = new URL(target().web).origin;
          expect(watchHtml).toContain('<meta name="twitter:card" content="player"');
          expect(watchHtml).toContain(`<meta name="twitter:player" content="${webOrigin}/embed/v/${videoId}?autoplay=1"`);
          expect(watchHtml).toContain(`<meta name="twitter:player:stream" content="${view.contentUrl}"`);
          expect(watchHtml).toContain('<meta name="twitter:player:stream:content_type" content="video/mp4"');
          expect(watchHtml).toMatch(/<meta name="twitter:player:width" content="[1-9]\d*"/);
          expect(watchHtml).toMatch(/<meta name="twitter:player:height" content="[1-9]\d*"/);

          await page.goto(watchUrl(videoId));
          await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30000 });
          expect(await playFor(page, 2)).toBeGreaterThan(2);

          const studio = `${target().web}/en/studio/${channelId}/content/videos/${videoId}/edit`;
          const manifest = page.waitForResponse((response) => {
            const url = new URL(response.url());
            return page.url() === studio && url.hostname === MEDIA_HOST && url.pathname.endsWith('/master.m3u8') && response.ok();
          });
          await page.goto(studio);
          const preview = page.getByTestId('video-edit-preview');
          expect(await playFor(page, 2)).toBeGreaterThan(2);
          await manifest;
          await expect(preview.locator('.vjs-duration-display')).toContainText(/[1-9]/);
          return;
        }
        expect(view.thumbnailChoices).toHaveLength(5);
        expect(view.thumbnailChoices?.every((url) => new URL(url).host === MEDIA_HOST)).toBe(true);
        const uploadChoices = page.getByTestId('uploaded-thumbnail-choices');
        await expect(uploadChoices.getByTestId('thumbnail-auto-option')).toHaveCount(5, { timeout: 60_000 });
        await expect(uploadChoices.getByTestId('thumbnail-auto-option').first()).toBeVisible();
        // The finished upload ends at the thumbnail's Save (owner 2026-12-20)
        expect(await belowSave(page)).toEqual({ saves: 1, problems: [] });
        if (SHOTS) {
          const viewport = page.viewportSize()!;
          await page.emulateMedia({ colorScheme: 'dark' });
          await expect(page.locator('html')).toHaveClass(/dark/);
          for (const [device, size] of [['desktop', { width: 1440, height: 960 }], ['phone', { width: 390, height: 844 }]] as const) {
            await page.setViewportSize(size);
            await saveFrames(page, SHOTS, `upload-finished-${UPLOAD_LOCALE}-${device}`);
          }
          await page.emulateMedia({ colorScheme: null });
          await page.setViewportSize(viewport);
        }
        const openPicker = async (locale: 'en' | 'ar', editor = page) => {
          await editor.goto(`${target().web}/${locale}/studio/${channelId}/content/videos/${videoId}/edit`);
          const picker = editor.getByTestId('thumbnail-selector');
          await picker.scrollIntoViewIfNeeded();
          await expect(picker.getByRole('radio')).toHaveCount(5);
          const frames = picker.getByTestId('thumbnail-image');
          await expect.poll(() => frames.evaluateAll((images) => images.every((element) => {
            const img = element as HTMLImageElement;
            return img.complete && img.naturalHeight > img.naturalWidth && img.naturalWidth > 0;
          }))).toBe(true);
          return picker;
        };

        const capture = process.env.R2_THUMBNAIL_CAPTURE_DIR;
        const layouts = capture ? [['en', 'desktop'], ['en', 'phone'], ['ar', 'desktop'], ['ar', 'phone']] as const
          : [['ar', 'phone']] as const;
        for (const [locale, device] of layouts) {
          const editor = await page.context().newPage();
          try {
            await editor.emulateMedia({ colorScheme: 'dark' });
            await editor.setViewportSize(device === 'phone' ? { width: 390, height: 844 } : { width: 1440, height: 960 });
            const picker = await openPicker(locale, editor);
            await expect(editor.locator('html')).toHaveClass(/dark/);
            const selected = picker.getByRole('radio').nth(2);
            await selected.click();
            await expect(selected).toHaveAttribute('aria-checked', 'true');
            await expect(picker.getByTestId('thumbnail-current-selection')).toContainText(
              locale === 'ar' ? 'صورة مصغرة تلقائية ٣' : 'Auto-generated thumbnail 3',
            );
            await expect(selected.getByTestId('thumbnail-selected-badge')).toBeVisible();
            await editor.evaluate(() => document.fonts.ready);
            await picker.evaluate((element) => element.scrollIntoView({ block: 'center' }));
            const geometry = await picker.evaluate((element) => {
              const { left, right } = element.getBoundingClientRect();
              return { left, right, viewport: window.innerWidth, content: document.documentElement.scrollWidth };
            });
            expect(geometry.content).toBe(geometry.viewport);
            expect(geometry.left).toBeGreaterThanOrEqual(0);
            expect(geometry.right).toBeLessThanOrEqual(geometry.viewport);
            if (capture) await editor.screenshot({ path: join(capture, `${locale}-${device}.png`), animations: 'disabled' });
          } finally {
            await editor.close();
          }
        }

        const picker = await openPicker('en');
        const choice = picker.getByRole('radio').nth(1);
        await choice.click();
        await expect(choice).toHaveAttribute('aria-checked', 'true');
        await expect(picker.getByTestId('thumbnail-current-selection')).toContainText('Auto-generated thumbnail 2');
        await page.getByTestId('video-edit-save').click();
        const recordUrl = `${CONTROL}/__stack/r2/videos/${videoId}`;
        await expect.poll(async () => {
          const stored = await (await fetch(recordUrl)).json() as { thumbnailUrl: string };
          return stored.thumbnailUrl;
        }).toMatch(/\/priv\/-\/[^/]+\/cs[a-f0-9]{30}\/choice_2\.jpg$/);
        const edited = await apiFetch(user, `/api/videos/${videoId}?for=edit`, { headers: { channelId } });
        const refreshed = await edited.json() as typeof view & { selectedThumbnailChoice?: number };
        expect(refreshed.selectedThumbnailChoice).toBe(2);
        expect(refreshed.thumbnailUrl).toMatch(/\/priv\/f\d{10}\.[^/]+\/[^/]+\/cs[a-f0-9]{30}\/choice_2\.jpg$/);
      } finally {
        rmSync(clip, { force: true });
        if (videoId) await apiFetch(user, `/api/videos/${videoId}/permanent`, { method: 'DELETE', headers: { channelId } });
        await removeChannelOverride(channelId);
      }
    });
  }
});
