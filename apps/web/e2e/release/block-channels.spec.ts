/**
 * Release regression: a viewer blocks a channel (wiki AUN-VIEWER-BLOCKS), en and ar.
 *
 * A new creator uploads a video with a title nobody else uses. A viewer opens it, picks ⋯ › Block channel
 * and confirms: the channel's video is gone from search and from the home page for that viewer, and the
 * channel page says "You blocked this channel" with no Subscribe button. Unblocking in Settings › Blocked
 * channels brings it back. The blocked video is never in the page at all: not in the server's HTML (or the data
 * embedded in it) and never added to the DOM, not even before hydration (a recorder runs from the first byte).
 *
 * - Signed out (en, ar): the list is kept on the device (localStorage, mirrored in the aun_vb cookie the server
 *   renders from and sends api-videos as X-Viewer-Blocks).
 * - Signed in (en): the list is the account's (/api/blocked-channels), applied by api-videos to every list, and
 *   follows a new browser session.
 *
 * Everything is this spec's own, removed by the data scope afterwards.
 */
import { expect, type Page } from '@playwright/test';
import { test, ns } from './builders';
import { target } from './targets';
import { apiFetch, gotoSettled, type Locale } from './web-session';
import { watchUrl } from './videos';

// Signs users up through the auth server: traces would hold the password and code
test.use({ trace: 'off' });

const LOCALES: Locale[] = ['en', 'ar'];
const CHANNEL_BLOCKED: Record<Locale, string> = { en: 'You blocked this channel', ar: 'لقد حظرت هذه القناة' };
const BLOCKED_TOAST: Record<Locale, string> = { en: 'Channel blocked', ar: 'حُظرت القناة' };

/** Letters only: one word the index keeps whole, unique to this run */
function uniqueWord(prefix: string): string {
  return `${prefix}${Date.now().toString(36).replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!)}`;
}

async function answerConsent(page: Page): Promise<void> {
  await page.context().addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web, sameSite: 'Lax' }]);
}

/** The search API lists the video (the indexer has caught up) */
async function waitIndexed(word: string, videoId: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const res = await fetch(`${target().api}/api/search?q=${encodeURIComponent(word)}&type=video`);
        const body = (await res.json().catch(() => ({}))) as { results?: Array<{ type: string; id: string }> };
        return (body.results ?? []).some((r) => r.type === 'video' && r.id === videoId);
      },
      { timeout: 90000, intervals: [2000] },
    )
    .toBe(true);
}

function searchResult(page: Page, videoId: string) {
  return page.locator(`[data-testid="search-result"][data-result-id="${videoId}"]`);
}

async function blockFromWatchPage(page: Page, locale: Locale, videoId: string): Promise<void> {
  await gotoSettled(page, watchUrl(videoId, locale));
  await page.getByTestId('watch-more-button').click();
  await page.getByTestId('watch-more-block-channel').click();
  await page.getByTestId('block-confirm-confirm').click();
  await expect(page.getByTestId('block-toast')).toContainText(BLOCKED_TOAST[locale]);
}

/**
 * Records, from before the first byte is parsed, every element of the blocked video that enters the page
 * (server HTML, hydration or later): it must never be there, not even for a frame.
 */
async function watchFirstPaint(page: Page, videoId: string): Promise<void> {
  await page.addInitScript((id: string) => {
    const w = window as unknown as { __blockedSeen?: string[] };
    if (w.__blockedSeen) return;
    w.__blockedSeen = [];
    const selector = `[data-video-id="${id}"], [data-result-id="${id}"], a[href*="${id}"]`;
    const check = (node: Node) => {
      if (!(node instanceof Element)) return;
      if (node.matches(selector) || node.querySelector(selector)) w.__blockedSeen!.push(`${location.pathname}: ${node.outerHTML.slice(0, 160)}`);
    };
    new MutationObserver((records) => records.forEach((r) => r.addedNodes.forEach(check))).observe(document, { childList: true, subtree: true });
  }, videoId);
}

async function expectNeverPainted(page: Page, url: string, videoId: string): Promise<void> {
  // The server's HTML (with this browser's cookies) carries no trace of it: not painted, not in the data
  const html = await (await page.context().request.get(url)).text();
  expect(html.includes(videoId), `${url}: the server HTML holds the blocked video`).toBe(false);
  await gotoSettled(page, url);
  // The page has drawn its results (or its empty state) before the absence is checked
  await page.waitForLoadState('networkidle').catch(() => undefined);
  const seen = await page.evaluate(() => (window as unknown as { __blockedSeen?: string[] }).__blockedSeen ?? null);
  expect(seen, 'the first-paint recorder ran').not.toBeNull();
  expect(seen, `${url}: the blocked video entered the page`).toEqual([]);
}

async function expectHidden(page: Page, locale: Locale, word: string, videoId: string, channelId: string): Promise<void> {
  await watchFirstPaint(page, videoId);
  await expectNeverPainted(page, `${target().web}/${locale}/search?q=${encodeURIComponent(word)}`, videoId);
  await expect(searchResult(page, videoId)).toHaveCount(0);
  await expectNeverPainted(page, `${target().web}/${locale}`, videoId);
  await expect(page.locator(`[data-testid="video-card"][data-video-id="${videoId}"]`)).toHaveCount(0);
  await gotoSettled(page, `${target().web}/${locale}/channels/${encodeURIComponent(channelId)}`);
  await expect(page.getByTestId('channel-blocked')).toContainText(CHANNEL_BLOCKED[locale]);
  // A blocked channel offers no Subscribe and no bell, only Unblock
  await expect(page.getByTestId('channel-subscribe-button')).toHaveCount(0);
}

async function unblockInSettings(page: Page, locale: Locale, channelId: string, opts: { signedIn?: boolean } = {}): Promise<void> {
  await gotoSettled(page, `${target().web}/${locale}/settings/blocked-channels`);
  const row = page.locator(`[data-testid="blocked-channel"][data-kind="channel"][data-id="${channelId}"]`);
  await expect(row).toBeVisible({ timeout: 30000 });
  // Signed in, the row goes at once and the account's list changes when the DELETE answers: wait for it
  const removed = opts.signedIn
    ? page.waitForResponse(
        (r) => r.request().method() === 'DELETE' && r.url().includes(`/api/blocked-channels/channel/${encodeURIComponent(channelId)}`),
        { timeout: 30000 },
      )
    : null;
  await row.getByTestId('blocked-channel-unblock').click();
  if (removed) expect((await removed).ok()).toBe(true);
  await expect(row).toHaveCount(0);
}

test.describe('Release: blocking a channel', () => {
  for (const locale of LOCALES) {
    test(`signed out: block from the watch page hides the channel from search and home; unblock restores (${locale})`, async ({ browser, ownData }) => {
      test.setTimeout(420000);
      const creator = await ownData.createCreator(browser, `blk-${locale}`);
      const channelId = creator.channelIds[0]!;
      const word = uniqueWord('blockable');
      const video = await ownData.createVideo(creator.user, channelId, { title: `${word} ${ns()}` });
      await waitIndexed(word, video.id);

      const context = await browser.newContext();
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width: 1280, height: 900 });
        await answerConsent(page);
        // Before: search shows the video
        await gotoSettled(page, `${target().web}/${locale}/search?q=${encodeURIComponent(word)}`);
        await expect(searchResult(page, video.id)).toBeVisible({ timeout: 30000 });

        await blockFromWatchPage(page, locale, video.id);
        await expectHidden(page, locale, word, video.id, channelId);

        await unblockInSettings(page, locale, channelId);
        await gotoSettled(page, `${target().web}/${locale}/search?q=${encodeURIComponent(word)}`);
        await expect(searchResult(page, video.id)).toBeVisible({ timeout: 30000 });
        await gotoSettled(page, `${target().web}/${locale}/channels/${encodeURIComponent(channelId)}`);
        await expect(page.getByTestId('channel-blocked')).toHaveCount(0);
      } finally {
        await context.close();
      }
    });
  }

  test('signed in: the block is the account’s and follows a new browser session (en)', async ({ browser, ownData }) => {
    test.setTimeout(420000);
    const creator = await ownData.createCreator(browser, 'blk-acct');
    const channelId = creator.channelIds[0]!;
    const word = uniqueWord('blockacct');
    const video = await ownData.createVideo(creator.user, channelId, { title: `${word} ${ns()}` });
    await waitIndexed(word, video.id);

    const first = await browser.newContext();
    let state: Awaited<ReturnType<typeof first.storageState>>;
    let viewer: Awaited<ReturnType<typeof ownData.createUser>>;
    try {
      const page = await first.newPage();
      await page.setViewportSize({ width: 1280, height: 900 });
      viewer = await ownData.createUser(page, 'blk-viewer');
      await answerConsent(page);
      await blockFromWatchPage(page, 'en', video.id);
      // Saved on the account
      await expect
        .poll(async () => {
          const res = await apiFetch(viewer, '/api/blocked-channels');
          const body = (await res.json().catch(() => ({}))) as { items?: Array<{ kind: string; id: string }> };
          return (body.items ?? []).some((i) => i.kind === 'channel' && i.id === channelId);
        }, { timeout: 15000 })
        .toBe(true);
      state = await first.storageState();
    } finally {
      await first.close();
    }

    // A new session of the same account, with nothing kept on the device
    const second = await browser.newContext({ storageState: { cookies: state!.cookies, origins: [] } });
    try {
      const page = await second.newPage();
      await page.setViewportSize({ width: 1280, height: 900 });
      await expectHidden(page, 'en', word, video.id, channelId);
      await unblockInSettings(page, 'en', channelId, { signedIn: true });
      await expect
        .poll(async () => {
          const res = await apiFetch(viewer!, '/api/blocked-channels');
          const body = (await res.json().catch(() => ({}))) as { items?: Array<{ id: string }> };
          return (body.items ?? []).map((i) => i.id);
        }, { timeout: 15000 })
        .not.toContain(channelId);
    } finally {
      await second.close();
    }
  });
});
