/**
 * A video opened at a position (Resume, a `t=` link) seeks while it loads. Video.js's HLS engine had two faults
 * there, fixed in patches/video.js@8.24.2.patch:
 *
 *  - A recording made of two parts (a live stream whose encoder connected again) has a small gap between them. With a fast
 *    network the second part was loaded before the browser had finished the seek, and the player took it for the place to
 *    go: it jumped over the rest of the first part.
 *  - A seek during the very first append asked to empty the buffer, found nothing in it yet, and left it. The segment for
 *    the new position was then placed behind the first one, so any video opened by a `t=` link could show the wrong part.
 *
 * Both are races, so each test holds the browser at the moment that matters. Chromium only: Safari plays HLS itself, and
 * the hold replaces parts of Media Source.
 */
import { expect, type Page } from '@playwright/test';
import { openHarness, test, video } from './harness';

test.skip(({ browserName }) => browserName !== 'chromium', 'the hold is made for Chromium');

const buffered = (page: Page) => video(page).evaluate((v: HTMLVideoElement) => Array.from({ length: v.buffered.length }, (_, i) => [v.buffered.start(i), v.buffered.end(i)] as const));

test('a recording with a reconnect opened before the seam stays there while the part after it loads', async ({ page }) => {
  // The browser "still seeks" until the part after the seam (at 14 s) is in the buffer, as on a slow device
  await page.addInitScript(() => {
    const proto = HTMLMediaElement.prototype;
    const native = Object.getOwnPropertyDescriptor(proto, 'seeking')!.get!;
    let held: HTMLMediaElement | null = null;
    let done = false;
    const seeks: number[] = [];
    Object.assign(window, { seeks });
    const both = (v: HTMLMediaElement) => v.buffered.length > 1 && v.buffered.end(v.buffered.length - 1) > 18;
    Object.defineProperty(proto, 'seeking', { configurable: true, get() { return held === this || native.call(this); } });
    window.addEventListener('seeking', (e) => {
      const v = e.target as HTMLMediaElement;
      seeks.push(v.currentTime);
      if (done || held || v.currentTime < 5) return;
      held = v;
      const timer = setInterval(() => {
        if (!both(v)) return;
        clearInterval(timer);
        // The check runs on every append: leave time for one more
        setTimeout(() => { held = null; done = true; v.dispatchEvent(new Event('seeked')); }, 500);
      }, 20);
    }, true);
    window.addEventListener('seeked', (e) => { if (held === e.target) e.stopImmediatePropagation(); }, true);
  });
  const player = await openHarness(page, { playlist: 'reconnect', resumeAt: 11 });
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(10);
  await player.locator('.vjs-big-play-button').click();
  await expect.poll(async () => (await buffered(page)).at(-1)?.[1] ?? 0, { timeout: 30_000 }).toBeGreaterThan(20);
  const ranges = await buffered(page);
  expect(ranges.length, `the fixture has its gap: ${JSON.stringify(ranges)}`).toBe(2);
  // It goes to 11 s and plays on from there; the only other seek there may be is over the gap itself, seconds later
  await page.waitForTimeout(700);
  expect(await page.evaluate(() => (window as unknown as { seeks: number[] }).seeks.map(Math.round))).toEqual([11]);
  expect(await video(page).evaluate((v: HTMLVideoElement) => v.currentTime)).toBeLessThan(14.1);
});

test('a seek during the first append: the part for the new position is where it belongs', async ({ page }) => {
  // The first append is cut in two: the header (the browser then knows the video, and the player goes to the link's position) and, only once
  // the player has asked for its position, the pictures. One append for the player.
  await page.addInitScript(() => {
    const add = MediaSource.prototype.addSourceBuffer;
    let sought: () => void;
    const seeking = new Promise<void>((resolve) => { sought = resolve; });
    window.addEventListener('seeking', () => setTimeout(() => sought(), 100), true);
    MediaSource.prototype.addSourceBuffer = function (type: string) {
      const buffer = add.call(this, type);
      const append = buffer.appendBuffer.bind(buffer);
      const updating = Object.getOwnPropertyDescriptor(SourceBuffer.prototype, 'updating')!.get!;
      let held = false;
      let first = true;
      Object.defineProperty(buffer, 'updating', { get: () => held || updating.call(buffer) });
      buffer.addEventListener('updateend', (e) => { if (held) e.stopImmediatePropagation(); });
      buffer.appendBuffer = (data: BufferSource) => {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        // The first moof box is where the pictures start
        const at = bytes.findIndex((_, i) => bytes[i + 4] === 0x6d && bytes[i + 5] === 0x6f && bytes[i + 6] === 0x6f && bytes[i + 7] === 0x66);
        if (!first || at <= 0) return append(data as ArrayBuffer);
        first = false;
        held = true;
        append(bytes.slice(0, at));
        void seeking.then(() => { held = false; append(bytes.slice(at)); });
      };
      return buffer;
    };
  });
  await openHarness(page, { start: 40 });
  await expect.poll(async () => (await buffered(page)).length, { timeout: 30_000 }).toBeGreaterThan(0);
  await expect.poll(async () => (await buffered(page)).at(-1)?.[1] ?? 0, { timeout: 30_000 }).toBeGreaterThan(41);
  const ranges = await buffered(page);
  expect(ranges[0]![0], `only the part around 40 s is loaded: ${JSON.stringify(ranges)}`).toBeGreaterThan(36);
  expect(await video(page).evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(40, 0);
});
