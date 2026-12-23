import { expect, type Browser, type Page } from '@playwright/test';
import { onLocalStack, test, type Creator, type DataScope } from './builders';
import { switchCreatorTier } from './creator-tier';
import { LOCAL_INTERNAL_KEY } from './media-providers';
import { belowSave, saveFrames, sideways } from './save-ends-page-rule';
import { target } from './targets';
import { apiFetch, type WebUser } from './web-session';

/**
 * Owner rule (2026-12-20): "ON ALL PAGES, IF YOU HAVE SAVE UNDER A SECTION THEN THAT IS THE END OF THAT PAGE."
 * Walks a run creator's Studio and account settings pages, en and ar, desktop and phone: each has one Save at most,
 * with nothing below it. On the video edit page the chapters are part of that Save: one press stores both.
 * One test per language and width, each with its own creator, videos and playlist (removed afterwards), so they run
 * at the same time. With SAVE_ENDS_PAGE_REVIEW_SHOTS set: frames of each page.
 */

const SHOTS = process.env.SAVE_ENDS_PAGE_REVIEW_SHOTS;

const HAS_SAVE = ['brand', 'profile', 'layout', 'layout-tabs', 'design', 'post-new', 'video-edit', 'playlist'];
const LAYOUTS = { desktop: { width: 1440, height: 960 }, phone: { width: 390, height: 844 } } as const;

test.use({ trace: 'off', video: 'off', colorScheme: 'dark' });

/**
 * page.evaluate has no time limit of its own: on a page whose thread is blocked it waits until the whole test runs out,
 * and says nothing about the page. This fails after 20 s and names it.
 */
async function answer<T>(where: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${where}: the page froze (its script thread gave no answer for 20 s)`)), 20_000);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

async function ready(page: Page, where: string) {
  await expect(page.locator('#main-content, main, #page-content').last(), where).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#page-content [aria-busy="true"]:visible'), where).toHaveCount(0, { timeout: 30_000 });
  // Pages that read their data in the browser
  await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
  await answer(where, page.evaluate(() => Promise.race([document.fonts.ready.then(() => undefined), new Promise((resolve) => setTimeout(resolve, 5_000))])));
}

/** A scholar site with one page for the channel (an admin's grant; local stack only). Returns the page's id. */
async function grantSite(
  ownData: { onCleanup(what: string, run: () => Promise<Response | unknown>): void },
  owner: WebUser,
  channelId: string,
): Promise<string> {
  const granted = await siteCall(channelId, 'POST', { slug: `e2e-${Date.now().toString(36)}-${test.info().parallelIndex}`, tier: 'white-label' });
  expect(granted.status, `grant a site: ${await granted.text()}`).toBe(201);
  // LIFO cleanup: the page is registered second so it is removed before the site is revoked,
  // and both run with a refreshed token before ownData removes the channel and account.
  ownData.onCleanup(`site ${channelId}`, () => siteCall(channelId, 'DELETE'));
  const created = await apiFetch(owner, `/api/sites/channel/${channelId}/pages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug: 'books', title: { en: 'Books', ar: 'الكتب' } }),
  });
  expect(created.status).toBe(201);
  const pageId = ((await created.json()) as { page: { id: string } }).page.id;
  ownData.onCleanup(`site page ${pageId}`, () => apiFetch(owner, `/api/sites/channel/${channelId}/pages/${pageId}`, { method: 'DELETE' }));
  return pageId;
}
const siteCall = (channelId: string, method: string, body?: unknown) =>
  fetch(`${target().api}/internal/sites/${channelId}`, { method, headers: { 'content-type': 'application/json', 'X-API-Key': LOCAL_INTERNAL_KEY }, body: body ? JSON.stringify(body) : undefined });

/** A creator whose channel may have a design, with a chaptered video and a playlist. */
async function studioCreator(browser: Browser, ownData: DataScope) {
  const creator = await ownData.createCreator(browser, 'save-ends');
  await switchCreatorTier(creator.user, 'unlimited');
  const channel = creator.channelIds[0]!;
  const video = await ownData.createVideo(creator.user, channel, { clip: 'landscape90', title: 'Patience in the Quran', chapters: true });
  return { creator, channel, video, edit: `studio/${channel}/content/videos/${video.id}/edit` };
}

/** Runs `walk` on a page signed in as the creator. */
async function asCreator(browser: Browser, creator: Creator, viewport: { width: number; height: number }, walk: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ storageState: creator.state, colorScheme: 'dark', reducedMotion: 'reduce', viewport });
  try {
    await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web, sameSite: 'Lax' }]);
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.setDefaultNavigationTimeout(30_000);
    await walk(page);
  } finally {
    // A frozen page never closes; the browser goes with the failed test's worker
    await Promise.race([context.close(), new Promise((resolve) => setTimeout(resolve, 15_000))]);
  }
}

test.describe('Release: a Studio page ends at its Save', () => {
  for (const layout of ['desktop', 'phone'] as const) {
    for (const locale of ['en', 'ar'] as const) {
      test(`one Save per page with nothing below it (${locale}, ${layout})`, async ({ browser, ownData }) => {
        test.setTimeout(300_000);
        const { creator, channel, video, edit } = await studioCreator(browser, ownData);
        const playlist = await ownData.createPlaylist(creator.user, channel, { title: 'Short reminders', videoIds: [video.id] });
        const studio = `studio/${channel}`;
        const pages: [string, string][] = [
          ['brand', `${studio}/settings/brand`], ['general', `${studio}/settings/general`], ['team', `${studio}/settings/permissions`],
          ['profile', `${studio}/customisation/profile`], ['layout', `${studio}/customisation/layout`], ['layout-tabs', `${studio}/customisation/layout?view=tabs`], ['design', `${studio}/customisation/design`],
          ['social', `${studio}/social`], ['site', `${studio}/site`], ['live', `${studio}/content/live`], ['post-new', `${studio}/content/posts/new`],
          ['video-edit', edit], ['video-titles', `${studio}/content/videos/${video.id}/titles`],
          ['playlist-new', `${studio}/playlists/new`], ['playlist', `${studio}/playlists/${playlist}`],
          ['privacy', 'settings/privacy'], ['public-profile', 'settings/public-profile'], ['upload-defaults', 'settings/upload-defaults'], ['channel-move', `settings/channel/${channel}/move`],
        ];
        if (onLocalStack()) pages.push(['site-page', `${studio}/site/pages/${await grantSite(ownData, creator.user, channel)}`]);
        await asCreator(browser, creator, LAYOUTS[layout], async (page) => {
          for (const [name, path] of pages) {
            const where = `${name} (${locale}, ${layout})`;
            await test.step(where, async () => {
              const response = await page.goto(`${target().web}/${locale}/${path}`);
              // A feature that is off here (sites, channel moves) has no page
              if (response?.status() === 404) return;
              await ready(page, where);
              if (name === 'video-edit') {
                await page.getByTestId('chapter-edit-existing').click();
                await expect(page.getByTestId('chapter-row').first()).toBeVisible();
              }
              if (HAS_SAVE.includes(name)) await expect(page.locator('[data-save-bar]:visible').or(page.getByTestId('channel-name-edit')).first(), where).toBeVisible({ timeout: 30_000 });
              // Its Save shows once something changed
              if (name === 'profile') {
                await page.getByTestId('channel-name-edit').click();
                await page.getByTestId('channel-name-input').fill('Patience and gratitude');
                await page.getByTestId('channel-name-input').press('Enter');
                await expect(page.getByTestId('unsaved-changes-bar')).toHaveAttribute('data-state', 'dirty');
              }
              const { saves, problems } = await answer(where, belowSave(page));
              expect.soft(problems, `${path} (${locale}, ${layout})`).toEqual([]);
              expect.soft(await answer(where, sideways(page)), `${path} (${locale}, ${layout}) is wider than the screen`).toBe(0);
              if (HAS_SAVE.includes(name)) expect.soft(saves, `${name} has its Save (${locale}, ${layout})`).toBe(1);
              if (SHOTS) await saveFrames(page, SHOTS, `studio-${name}-${locale}-${layout}`);
            });
          }
        });
      });
    }
  }

  test('chapters are stored by the video page\'s Save', async ({ browser, ownData }) => {
    const { creator, edit } = await studioCreator(browser, ownData);
    await asCreator(browser, creator, { width: 1280, height: 720 }, async (page) => {
      await page.goto(`${target().web}/en/${edit}`);
      await ready(page, 'video-edit');
      await page.getByTestId('chapter-edit-existing').click();
      await page.getByTestId('chapter-title').first().fill('Opening words');
      await page.getByTestId('video-edit-save').click();
      await expect(page.getByTestId('video-edit-success')).toBeVisible();
      await page.reload();
      await ready(page, 'video-edit after a reload');
      await page.getByTestId('chapter-edit-existing').click();
      await expect(page.getByTestId('chapter-title').first()).toHaveValue('Opening words');
    });
  });
});
