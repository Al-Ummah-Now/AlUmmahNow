import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { ANONYMOUS_STATE } from './test-utils/auth-state';
import { useOwnData, type CreatedVideo } from './release/builders';
import { target } from './release/targets';

/**
 * An uncaught script error or console.error on a public page fails the build.
 * Inline scripts break silently otherwise: a bundler helper leaking into the
 * theme bootstrap (`__name is not defined`) only showed up in the console.
 *
 * The embed pages use the spec's own public video (release/builders.ts),
 * encoded so the embed has a player, and deleted afterwards.
 */
const PAGES = ['/en', '/ar', '/en/explore', '/en/search?q=mosque', '/en/settings', '/en/community-guidelines'];
const EMBEDS = [(id: string) => `/embed/v/${id}`, (id: string) => `/embed/comments/${id}`];

/** Connection failures say nothing about the page; a 4xx or 5xx on a normal page does. */
const NETWORK_NOISE = /net::ERR_/;

/**
 * Home's lists are kept for up to a minute (api-videos lib/ranking/homeCache.ts), so just after a spec has removed its videos
 * they can still name one: its card shows the placeholder, but the browser logs the missing picture. How many pictures of removed
 * videos the page asks for; a missing picture of a video that is still there is not counted, and fails the check below.
 */
async function removedVideosOn(page: Page, path: string): Promise<number> {
  const html = await (await page.request.get(path)).text();
  const ids = [...new Set([...html.matchAll(/\/thumb\/([0-9a-f-]{36})\.jpg/g)].map((m) => m[1]))];
  const states = await Promise.all(ids.map(async (id) => (await page.request.get(`${target().api}/api/videos/${id}`)).status()));
  return states.filter((status) => status === 404).length;
}

async function expectCleanConsole(page: Page, path: string) {
  await expect.poll(() => removedVideosOn(page, path), { message: `${path} no longer lists removed videos`, timeout: 90_000, intervals: [1000, 5000] }).toBe(0);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error' && !NETWORK_NOISE.test(message.text())) errors.push(`console.error: ${message.text()}`);
  });
  // "Failed to load resource" names no URL: list each failed response next to it, so a red run says which
  page.on('response', (response) => {
    if (response.status() >= 400) errors.push(`response ${response.status()}: ${response.request().method()} ${response.url()}`);
  });
  await page.goto(path, { waitUntil: 'load' });
  // An observation window: errors thrown after load (hydration, effects) count too
  await page.waitForTimeout(1500);
  expect(errors).toEqual([]);
}

test.describe('Console stays clean', () => {
  test.use({ storageState: ANONYMOUS_STATE });

  for (const path of PAGES) {
    test(`no console errors on ${path}`, async ({ page }) => {
      await expectCleanConsole(page, path);
    });
  }
});

test.describe('Console stays clean - embeds', () => {
  test.describe.configure({ mode: 'serial' });
  test.use({ storageState: ANONYMOUS_STATE });
  const data = useOwnData(test);
  let video: CreatedVideo;

  test.beforeAll(async ({ browser }) => {
    // Sign-up, then QA's encode (a slow one skips with #929)
    test.setTimeout(15 * 60000);
    const context = await browser.newContext();
    try {
      const owner = await data.createUser(await context.newPage(), 'console-embed');
      await data.grantCreator(owner);
      const channelId = await data.createChannel(owner);
      video = await data.createVideo(owner, channelId, { clip: 'landscape40', isPublic: true });
    } finally {
      await context.close();
    }
  });

  for (const embed of EMBEDS) {
    test(`no console errors on ${embed('<own video>')}`, async ({ page }) => {
      await expectCleanConsole(page, embed(video.id));
    });
  }
});
