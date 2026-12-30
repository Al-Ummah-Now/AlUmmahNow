/**
 * The caption on screen is the one for the time the viewer went to, paused or playing, in the page and in fullscreen.
 * The old one used to stay: patches/video.js@*.patch and src/lib/video/__tests__/caption-follows-time.test.ts.
 */
import { expect } from '@playwright/test';
import { openHarness, startPlayback, test } from './harness';

const TEXT = { en: ['Patience', 'Giving thanks'], ar: ['الصبر', 'الشكر لله'] } as const;
const vtt = (lang: 'en' | 'ar') => `WEBVTT\n\n00:00:00.000 --> 00:00:40.000\n${TEXT[lang][0]}\n\n00:00:40.000 --> 00:01:30.000\n${TEXT[lang][1]}\n`;

type PlayerEl = HTMLElement & { player: { textTracks(): ArrayLike<{ kind: string; mode: string; language: string }> } };

for (const lang of ['en', 'ar'] as const) {
  for (const place of ['in the page', 'fullscreen'] as const) {
    for (const state of ['paused', 'playing'] as const) {
      test(`the caption follows a seek, ${lang}, ${place}, ${state}`, async ({ page }) => {
        const player = await openHarness(page, { lang, captions: { en: vtt('en'), ar: vtt('ar') } });
        await startPlayback(page, player);
        // The track list is filled once the subtitles API has answered
        await expect.poll(() => player.evaluate((el, code) => {
          for (const track of Array.from((el as PlayerEl).player.textTracks())) {
            if (track.kind === 'subtitles' || track.kind === 'captions') track.mode = track.language.startsWith(code) ? 'showing' : 'disabled';
          }
          return !!el.querySelector('.vjs-text-track-display .vjs-text-track-cue');
        }, lang)).toBe(true);
        if (place === 'fullscreen') {
          await player.locator('.vjs-fullscreen-control').click();
          await expect(player).toHaveClass(/vjs-fullscreen|vjs-full-window/);
        }
        if (state === 'paused') await page.evaluate(() => document.querySelector<HTMLVideoElement>('.video-js video')!.pause());
        // More than once: a redraw as the controls come or go could hide a missed change
        for (const second of [45, 5, 46, 6]) {
          await page.evaluate((at) => { document.querySelector<HTMLVideoElement>('.video-js video')!.currentTime = at; }, second);
          await page.waitForFunction((at) => {
            const v = document.querySelector<HTMLVideoElement>('.video-js video')!;
            return !v.seeking && v.currentTime >= at - 0.1 && v.currentTime < at + 20;
          }, second, { timeout: 15_000 }).catch(() => { throw new Error(`the seek to ${second} s was lost`); });
          await expect(player.locator('.vjs-text-track-display .vjs-text-track-cue > div'), `at ${second} s`).toHaveText(TEXT[lang][second >= 40 ? 1 : 0]);
        }
        expect(await page.evaluate(() => document.querySelector<HTMLVideoElement>('.video-js video')!.paused)).toBe(state === 'paused');
      });
    }
  }
}
