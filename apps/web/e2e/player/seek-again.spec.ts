/**
 * A viewer who seeks again while the last seek still loads, or has only just ended, goes to the new place
 * (`moveSoon` in patches/video.js@*.patch).
 *
 * Video.js's HLS engine moves the playhead by itself: a seek that landed in a gap, and a video that stopped at one, go on
 * at the next loaded part. The browser reports a new time at once but its `seeking` event a moment later. In that moment
 * the engine judged the new time by the buffer of the old place: a seek from 46 s back to 6 s went to 46 s again, and the
 * video played on from there. Each test puts the second seek at exactly that moment, so it is the same in every browser.
 * The others are the other side: the moves the engine has to make are still made, a moment later.
 */
import { expect, type Page } from '@playwright/test';
import { openHarness, startPlayback, test, video } from './harness';

interface Loader { on(type: string, fn: () => void): void; off(type: string, fn: () => void): void }
interface Tech { seekable(): TimeRanges; vhs?: { playlistController_: { mainSegmentLoader_: Loader } }; on(type: string, fn: (e: { name?: string }) => void): void }
type PlayerEl = HTMLElement & { player: { tech(safe: boolean): Tech; play(): void } };
type SeekState = { hold: boolean; seeks: number[] };
const FROM = 46;
const TO = 6;

/** Every `seeking` the browser tells, and a hold on `seeked`: the seek then stays unfinished for the player, as on a slow device */
async function watchSeeks(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state: SeekState = { hold: false, seeks: [] };
    Object.assign(window, { seekState: state });
    window.addEventListener('seeked', (e) => { if (state.hold) e.stopImmediatePropagation(); }, true);
    window.addEventListener('seeking', (e) => { state.seeks.push((e.target as HTMLMediaElement).currentTime); }, true);
  });
}

const seeks = (page: Page) => page.evaluate(() => (window as unknown as { seekState: SeekState }).seekState.seeks.map((s) => Math.round(s * 10) / 10));

async function expectTheNewPlace(page: Page): Promise<void> {
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => (v.seeking ? -1 : v.currentTime)), 'the video plays from the new place').toBeGreaterThan(TO + 0.3);
  expect(await seeks(page), 'and nothing else moved it').toEqual([FROM, TO]);
  expect(await video(page).evaluate((v: HTMLVideoElement) => v.currentTime)).toBeLessThan(TO + 20);
}

test('a seek back while the seek before it still loads', async ({ page }) => {
  await watchSeeks(page);
  const player = await openHarness(page);
  await startPlayback(page, player);
  await player.evaluate((el, { from, to }) => new Promise<void>((resolve, reject) => {
    const state = (window as unknown as { seekState: SeekState }).seekState;
    const v = el.querySelector('video')!;
    const loader = (el as PlayerEl).player.tech(true).vhs?.playlistController_.mainSegmentLoader_;
    if (!loader) return reject(new Error('this browser plays HLS itself'));
    // Registered before the seek, so it runs before the engine's own check of the same append
    const appended = () => {
      const last = v.buffered.length - 1;
      // The engine judges a seek once two segments are loaded
      if (last < 0 || v.buffered.start(last) > from + 1 || v.buffered.end(last) < from + 5) return;
      loader.off('appended', appended);
      state.hold = false;
      v.currentTime = to;
      resolve();
    };
    loader.on('appended', appended);
    state.seeks.length = 0;
    state.hold = true;
    v.currentTime = from;
  }), { from: FROM, to: TO });
  await expectTheNewPlace(page);
});

test('a seek back just as the seek before it ends', async ({ page }) => {
  await watchSeeks(page);
  const player = await openHarness(page);
  await startPlayback(page, player);
  await page.evaluate((from) => {
    (window as unknown as { seekState: SeekState }).seekState.seeks.length = 0;
    document.querySelector<HTMLVideoElement>('.video-js video')!.currentTime = from;
  }, FROM);
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement, from) => !v.seeking && v.buffered.length > 0 && v.buffered.start(0) > from - 3 && v.buffered.end(0) > from + 5, FROM)).toBe(true);
  // WebKit now and then ends the old seek as the new one is made: it says "not seeking" at the new time, and `waiting`
  await video(page).evaluate((v: HTMLVideoElement, to) => {
    v.currentTime = to;
    Object.defineProperty(v, 'seeking', { configurable: true, get: () => false });
    v.dispatchEvent(new Event('waiting'));
    delete (v as { seeking?: boolean }).seeking;
  }, TO);
  await expectTheNewPlace(page);
});

for (const often of [false, true]) {
  test(`a real gap in the video is still skipped${often ? ', also when the browser says `waiting` over and over' : ''}`, async ({ page }) => {
    await watchSeeks(page);
    // The bright recording without its piece from 16 to 18 s: more than a browser plays over by itself (fixtures/hole)
    const player = await openHarness(page, { playlist: 'hole' });
    await startPlayback(page, player);
    await player.evaluate((el, often) => {
      const skips: string[] = [];
      Object.assign(window, { skips });
      const v = el.querySelector('video')!;
      (el as PlayerEl).player.tech(true).on('usage', (e) => { if (e.name === 'vhs-gap-skip') skips.push(e.name); });
      v.currentTime = 13;
      // Faster than the engine's wait, from the moment the video stands at the gap
      if (often) setInterval(() => { if (!v.seeking && v.buffered.length > 1 && v.currentTime < v.buffered.start(1) && v.buffered.end(0) - v.currentTime < 0.3) v.dispatchEvent(new Event('waiting')); }, 20);
    }, often);
    await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.currentTime), { message: 'the video plays on after the gap', timeout: 30_000 }).toBeGreaterThan(18.5);
    expect(await video(page).evaluate((v: HTMLVideoElement) => v.buffered.length), 'the fixture has its gap').toBeGreaterThan(1);
    expect(await page.evaluate(() => (window as unknown as { skips: string[] }).skips), 'and the engine skipped it, once').toEqual(['vhs-gap-skip']);
  });
}

test('Play at the end starts the video again, once', async ({ page }) => {
  await watchSeeks(page);
  const player = await openHarness(page, { src: 'dark' });
  await startPlayback(page, player);
  await player.evaluate((el) => {
    const v = el.querySelector('video')!;
    // What the Play button does, before the next video's countdown
    v.addEventListener('ended', () => {
      (window as unknown as { seekState: SeekState }).seekState.seeks.length = 0;
      (el as PlayerEl).player.play();
    }, { once: true });
    v.currentTime = v.duration - 1.5;
  });
  await expect.poll(() => seeks(page), { message: 'back to the start', timeout: 30_000 }).toContain(0);
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => !v.paused && !v.seeking && v.currentTime > 1 && v.currentTime < 15), 'it plays from there').toBe(true);
  expect(new Set(await seeks(page)), 'and only there').toEqual(new Set([0]));
});

test('Play after a long pause of a live stream goes to what is live now', async ({ page }) => {
  const player = await openHarness(page, { src: 'live' });
  await startPlayback(page, player);
  await video(page).evaluate((v: HTMLVideoElement) => v.pause());
  const windowStart = () => player.evaluate((el) => { const s = (el as PlayerEl).player.tech(true).seekable(); return s.length ? s.start(0) : 0; });
  const paused = await video(page).evaluate((v: HTMLVideoElement) => v.currentTime);
  // The window holds 12 s and moves on while the video is paused
  await expect.poll(windowStart, { message: 'the stream has gone on without the viewer', timeout: 45_000 }).toBeGreaterThan(paused + 1);
  const start = await windowStart();
  expect(await video(page).evaluate((v: HTMLVideoElement) => v.currentTime), 'a paused video stays where it is').toBeCloseTo(paused, 1);
  await player.evaluate((el) => (el as PlayerEl).player.play());
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => (v.seeking ? -1 : v.currentTime)), 'inside the live window again').toBeGreaterThanOrEqual(start);
});
