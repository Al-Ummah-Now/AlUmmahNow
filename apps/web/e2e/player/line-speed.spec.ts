/**
 * The quality follows how fast the parts really come. Chrome has an estimate of the line of its own (`navigator.connection`,
 * at most 10 Mbit/s), and Video.js took that for the speed for good: when only the video's server was slow, Chrome stayed on
 * the higher quality, gave each part up before it was there, and in the end asked for nothing more. Now the estimate chooses
 * the first quality only (patches/video.js@*.patch). The other browsers have no such estimate and pass the same tests.
 */
import { expect, type Locator, type Page } from '@playwright/test';
import { openHarness, test, video } from './harness';

/** The first number of a part's name: 0 is 360p, 1 is 720p */
const PART = /\/bright\/(\d)_(\d+)\.ts/;

interface Part { quality: string; at: number }

/** Chrome's estimate is 10 Mbit/s, whatever the line of this machine; every part takes `line.delay` ms */
async function openWithLine(page: Page, delay: number): Promise<{ delay: number; parts: Part[]; player: Locator }> {
  await page.addInitScript(() => {
    const connection = (navigator as unknown as { connection?: object }).connection;
    if (connection) Object.defineProperty(Object.getPrototypeOf(connection), 'downlink', { configurable: true, get: () => 10 });
  });
  const line = { delay, parts: [] as Part[] };
  const player = await openHarness(page, {
    onPart: async (route) => {
      line.parts.push({ quality: PART.exec(route.request().url())![1]!, at: Date.now() });
      await new Promise((resolve) => setTimeout(resolve, line.delay));
      await route.fallback().catch(() => {}); // given up by the player meanwhile
    },
  });
  return Object.assign(line, { player });
}

const play = (page: Page) => video(page).evaluate((v: HTMLVideoElement) => { v.muted = true; void v.play().catch(() => {}); });
const time = (page: Page) => video(page).evaluate((v: HTMLVideoElement) => v.currentTime);
const qualities = (parts: Part[]) => parts.map((part) => part.quality).join('');

test('a slow server: the player steps down and plays', async ({ page }) => {
  // Longer than the 3 s the player gives a part of 2 s
  const line = await openWithLine(page, 7000);
  await play(page);
  await expect.poll(() => time(page), { message: 'it plays', timeout: 45_000 }).toBeGreaterThan(1);
  expect(line.parts[0]!.quality, 'the first quality is the one for the estimate').toBe('1');
  expect(line.parts.at(-1)!.quality, `qualities asked for: ${qualities(line.parts)}`).toBe('0');
});

test('a fast line: the first quality is the one for the estimate, and it stays', async ({ page }) => {
  const line = await openWithLine(page, 50);
  await play(page);
  await expect.poll(() => time(page), { message: 'it plays', intervals: [20], timeout: 30_000 }).toBeGreaterThan(0.05);
  await expect.poll(() => line.parts.length, { timeout: 30_000 }).toBeGreaterThan(8);
  expect(qualities(line.parts)).toMatch(/^1+$/);
});

test('a line that gets slow and fast again: down, and up again', async ({ page }) => {
  const line = await openWithLine(page, 50);
  await play(page);
  await expect.poll(() => line.parts.length, { message: 'fast', timeout: 30_000 }).toBeGreaterThan(3);
  line.delay = 3500;
  await expect.poll(() => qualities(line.parts), { message: 'slow: down', timeout: 40_000 }).toContain('0');
  line.delay = 50;
  await expect.poll(() => qualities(line.parts), { message: 'fast again: up', timeout: 40_000 }).toMatch(/01/);
});

test('a quality the viewer chose stays, however slow the server is', async ({ page }) => {
  const line = await openWithLine(page, 50);
  await play(page);
  await expect.poll(() => line.parts.length, { timeout: 30_000 }).toBeGreaterThan(0);
  await line.player.locator('.vjs-fanous-settings').click();
  await page.locator('[data-row="quality"]').click();
  await page.getByRole('menuitemradio', { name: /720/ }).click();
  const before = line.parts.length;
  line.delay = 3000; // at this speed the player alone would step down
  await video(page).evaluate((v: HTMLVideoElement) => { v.currentTime = 60; });
  await expect.poll(() => line.parts.length - before, { message: 'more parts', timeout: 40_000 }).toBeGreaterThan(3);
  expect(qualities(line.parts.slice(before))).toMatch(/^1+$/);
});
