/**
 * The network goes away and the viewer seeks to a part that is not loaded: the player does not ask for it over and over
 * (lib/video/seek-recovery.ts tries again after growing waits), and plays on from there once the network is back.
 */
import { expect } from '@playwright/test';
import { openHarness, startPlayback, test, video } from './harness';

/** Longer than the first three waits of seek-recovery.ts (4, 4 and 8 s), so the next try comes after the network is back */
const OFFLINE_MS = 25_000;

test('a seek while offline: no flood of requests, and the video plays on when the network is back', async ({ page }) => {
  const player = await openHarness(page);
  await startPlayback(page, player);
  let offline = true;
  const asked: number[] = [];
  const start = Date.now();
  await page.route(/\/__player-fixtures\/.*\.(ts|m4s|mp4|m3u8)/, (route) => {
    if (!offline) return route.fallback();
    asked.push(Date.now() - start);
    return route.abort('internetdisconnected');
  });
  const seeks = await video(page).evaluateHandle((v: HTMLVideoElement) => {
    const times: number[] = [];
    v.addEventListener('seeking', () => times.push(v.currentTime));
    v.currentTime = 75;
    return times;
  });
  await page.waitForTimeout(OFFLINE_MS);
  const sought = await seeks.jsonValue();
  // Every try asks once or twice. Tries at 4, 8 and 16 s, after the seek itself
  expect(asked.length, `requests at ${asked.join(', ')} ms, seeks to ${sought.join(', ')}`).toBeLessThanOrEqual(10);
  offline = false;
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => (v.seeking ? -1 : v.currentTime)), { message: 'it plays on from there', timeout: 45_000 }).toBeGreaterThan(75.5);
});

test('a seek on a slow line: the part it needs is not asked for again and again', async ({ page }) => {
  // Chrome tells the player how fast the line is, and the player goes by that. On a slow one it takes the lowest quality
  await page.addInitScript(() => {
    const line = (navigator as unknown as { connection?: object }).connection;
    if (line) Object.defineProperty(Object.getPrototypeOf(line), 'downlink', { configurable: true, get: () => 0.05 });
  });
  const player = await openHarness(page);
  await startPlayback(page, player);
  const asked: number[] = [];
  const start = Date.now();
  // Slower than the wait of seek-recovery.ts: a player that seeks again at each wait never gets it
  await page.route(/\/__player-fixtures\/.*\.(ts|m4s)/, async (route) => {
    asked.push(Date.now() - start);
    await new Promise((resolve) => setTimeout(resolve, 7000));
    await route.fallback().catch(() => {}); // given up by the player meanwhile
  });
  await video(page).evaluate((v: HTMLVideoElement) => { v.currentTime = 75; });
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => (v.seeking ? -1 : v.currentTime)), { message: 'it plays on from there', timeout: 50_000 }).toBeGreaterThan(75.5);
  expect(asked.length, `requests at ${asked.join(', ')} ms`).toBeLessThanOrEqual(12);
});
