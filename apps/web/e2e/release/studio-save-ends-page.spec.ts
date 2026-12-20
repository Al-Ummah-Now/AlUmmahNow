import { expect, type Page } from '@playwright/test';
import { onLocalStack, test } from './builders';
import { switchCreatorTier } from './creator-tier';
import { LOCAL_INTERNAL_KEY } from './media-providers';
import { belowSave, saveFrames, sideways } from './save-ends-page-rule';
import { target } from './targets';
import { apiFetch, type WebUser } from './web-session';

/**
 * Owner rule (2026-12-20): "ON ALL PAGES, IF YOU HAVE SAVE UNDER A SECTION THEN THAT IS THE END OF THAT PAGE."
 * Walks a run creator's Studio and account settings pages, en and ar, desktop and phone: each has one Save at most,
 * with nothing below it. On the video edit page the chapters are part of that Save: one press stores both.
 * With SAVE_ENDS_PAGE_REVIEW_SHOTS set: frames of each page. Own creator, videos and playlist, removed afterwards.
 */

const SHOTS = process.env.SAVE_ENDS_PAGE_REVIEW_SHOTS;

const HAS_SAVE = ['brand', 'profile', 'layout', 'layout-tabs', 'design', 'post-new', 'video-edit', 'playlist'];

test.use({ trace: 'off', video: 'off', colorScheme: 'dark' });

async function ready(page: Page) {
  await expect(page.locator('#main-content, main, #page-content').last()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#page-content [aria-busy="true"]:visible')).toHaveCount(0, { timeout: 30_000 });
  // Pages that read their data in the browser
  await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
  await page.evaluate(() => document.fonts.ready);
}

/** A scholar site with one page for the channel (an admin's grant; local stack only). Returns the page's id. */
async function grantSite(owner: WebUser, channelId: string): Promise<string> {
  const granted = await siteCall(channelId, 'POST', { slug: `e2e-${Date.now().toString(36)}`, tier: 'white-label' });
  expect(granted.status, `grant a site: ${await granted.text()}`).toBe(201);
  const created = await apiFetch(owner, `/api/sites/channel/${channelId}/pages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug: 'books', title: { en: 'Books', ar: 'الكتب' } }),
  });
  expect(created.status).toBe(201);
  return ((await created.json()) as { page: { id: string } }).page.id;
}
const siteCall = (channelId: string, method: string, body?: unknown) =>
  fetch(`${target().api}/internal/sites/${channelId}`, { method, headers: { 'content-type': 'application/json', 'X-API-Key': LOCAL_INTERNAL_KEY }, body: body ? JSON.stringify(body) : undefined });

test.describe('Release: a Studio page ends at its Save', () => {
  test('one Save per page with nothing below it; chapters are stored by the video page\'s Save', async ({ browser, ownData }) => {
    test.setTimeout(900_000);
    const creator = await ownData.createCreator(browser, 'save-ends');
    await switchCreatorTier(creator.user, 'unlimited'); // its channel may have a design
    const channel = creator.channelIds[0]!;
    const video = await ownData.createVideo(creator.user, channel, { clip: 'landscape90', title: 'Patience in the Quran', chapters: true });
    const playlist = await ownData.createPlaylist(creator.user, channel, { title: 'Short reminders', videoIds: [video.id] });
    const studio = `studio/${channel}`;
    const edit = `${studio}/content/videos/${video.id}/edit`;
    const pages: [string, string][] = [
      ['brand', `${studio}/settings/brand`], ['general', `${studio}/settings/general`], ['team', `${studio}/settings/permissions`],
      ['profile', `${studio}/customisation/profile`], ['layout', `${studio}/customisation/layout`], ['layout-tabs', `${studio}/customisation/layout?view=tabs`], ['design', `${studio}/customisation/design`],
      ['social', `${studio}/social`], ['site', `${studio}/site`], ['live', `${studio}/content/live`], ['post-new', `${studio}/content/posts/new`],
      ['video-edit', edit], ['video-titles', `${studio}/content/videos/${video.id}/titles`],
      ['playlist-new', `${studio}/playlists/new`], ['playlist', `${studio}/playlists/${playlist}`],
      ['privacy', 'settings/privacy'], ['public-profile', 'settings/public-profile'], ['upload-defaults', 'settings/upload-defaults'], ['channel-move', `settings/channel/${channel}/move`],
    ];
    // The site and its page go at the end, even when a step fails: the run's leftover check finds a page left in R2
    let sitePage: string | undefined;
    if (onLocalStack()) {
      sitePage = await grantSite(creator.user, channel);
      pages.push(['site-page', `${studio}/site/pages/${sitePage}`]);
    }
    try {
      for (const [layout, viewport] of [['desktop', { width: 1440, height: 960 }], ['phone', { width: 390, height: 844 }]] as const) {
        const context = await browser.newContext({ storageState: creator.state, colorScheme: 'dark', reducedMotion: 'reduce', viewport });
        await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web }]);
        const page = await context.newPage();
        for (const locale of ['en', 'ar'] as const) {
          for (const [name, path] of pages) {
            const response = await page.goto(`${target().web}/${locale}/${path}`);
            // A feature that is off here (sites, channel moves) has no page
            if (response?.status() === 404) continue;
            await ready(page);
            if (name === 'video-edit') {
              await page.getByTestId('chapter-edit-existing').click();
              await expect(page.getByTestId('chapter-row').first()).toBeVisible();
            }
            if (HAS_SAVE.includes(name)) await expect(page.locator('[data-save-bar]:visible').or(page.getByTestId('channel-name-edit')).first(), name).toBeVisible({ timeout: 30_000 });
            // Its Save shows once something changed
            if (name === 'profile') {
              await page.getByTestId('channel-name-edit').click();
              await page.getByTestId('channel-name-input').fill('Patience and gratitude');
              await page.getByTestId('channel-name-input').press('Enter');
              await expect(page.getByTestId('unsaved-changes-bar')).toHaveAttribute('data-state', 'dirty');
            }
            const { saves, problems } = await belowSave(page);
            expect.soft(problems, `${path} (${locale}, ${layout})`).toEqual([]);
            expect.soft(await sideways(page), `${path} (${locale}, ${layout}) is wider than the screen`).toBe(0);
            if (HAS_SAVE.includes(name)) expect.soft(saves, `${name} has its Save (${locale}, ${layout})`).toBe(1);
            if (SHOTS) await saveFrames(page, SHOTS, `studio-${name}-${locale}-${layout}`);
          }
        }
        await context.close();
      }

      const context = await browser.newContext({ storageState: creator.state });
      await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web }]);
      const page = await context.newPage();
      await page.goto(`${target().web}/en/${edit}`);
      await page.getByTestId('chapter-edit-existing').click();
      await page.getByTestId('chapter-title').first().fill('Opening words');
      await page.getByTestId('video-edit-save').click();
      await expect(page.getByTestId('video-edit-success')).toBeVisible();
      await page.reload();
      await page.getByTestId('chapter-edit-existing').click();
      await expect(page.getByTestId('chapter-title').first()).toHaveValue('Opening words');
      await context.close();
    } finally {
      if (sitePage) {
        const removed = await apiFetch(creator.user, `/api/sites/channel/${channel}/pages/${sitePage}`, { method: 'DELETE' });
        expect(removed.ok, `remove the site page: ${removed.status}`).toBe(true);
        expect((await siteCall(channel, 'DELETE')).ok).toBe(true);
      }
    }
  });
});
