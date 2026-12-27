import { test, expect } from './fixtures';
import type { Locator, Page } from '@playwright/test';
import { ANONYMOUS_STATE, AUTH_STATE } from './test-utils/auth-state';
import {
  apiAs,
  apiGet,
  channelsOf,
  clickUntil,
  createPlaylist,
  deletePlaylistQuietly,
  deletePlaylistsTitled,
  expectRtl,
  fillStable,
  listChannelPlaylists,
  listPublicChannelVideos,
  playlistToolsDeployed,
  tempName,
} from './test-utils/channel-content';
import { ownPublicVideos } from './test-utils/own-public-video';

/**
 * Playlists: the channel playlist manager (/studio/[id]/playlists:
 * create, rename, change visibility, delete; adding videos is in
 * 56-playlist-tools) and the playlist page
 * (/playlist/[id]: info, Play all, owner reorder/remove).
 *
 * Writes go to the single user's own channel; every playlist a test creates
 * is titled "E2E Temp …" and deleted afterwards. The viewed playlist is this
 * file's own: another creator's channel with two public videos and a playlist of
 * them, made in beforeAll and deleted afterwards.
 */

// One worker runs this file's tests in order, so its own data (beforeAll) is made once
test.describe.configure({ mode: 'default' });

// The first video's title is longer than two lines of a phone row, in both languages
const own = ownPublicVideos(test, 'playlists', [
  { title: 'E2E An explanation of the Forty Hadith with questions from the audience', titleAr: 'شرح الأربعين النووية كاملة مع أسئلة الحاضرين وأجوبتها في مجلس واحد' },
  {},
], { playlist: true });
/** The file's own playlist channel */
const ownChannel = () => ({ id: own.channelId(), name: own.channelName() });

const owner = 'single' as const;
const channelId = () => channelsOf(owner).main.id;

/**
 * The manager lists the channel's playlists with GET /api/playlists?channelId=,
 * which scans the whole playlists bucket: about 13 s on a quiet QA and over
 * 30 s while the E2E jobs run (#909). Waits on that list allow for it.
 */
const PLAYLIST_LIST_TIMEOUT = 90_000;

async function openManager(page: Page, locale: 'en' | 'ar' = 'en') {
  await page.goto(`/${locale}/studio/${channelId()}/playlists`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  // List finished loading (either rows or the empty state)
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: PLAYLIST_LIST_TIMEOUT });
}

/** Loaded and actually occupying space: a collapsed 0px box must fail this */
async function expectImageShown(image: Locator) {
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  const box = await image.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThan(20);
}

/**
 * The playlist page's rows on a phone, and on a tablet where the panel leaves the list as little room: the title has
 * room for whole words, two lines of it show, and the owner's buttons are big enough to touch and clear of it.
 */
async function expectRoomyRows(page: Page, buttons: number) {
  for (const width of [320, 360, 390, 430, 768]) {
    await page.setViewportSize({ width, height: 844 });
    const rows = page.getByTestId('playlist-videos').getByRole('listitem');
    await expect(rows.first()).toBeVisible();
    const seen = await rows.evaluateAll((items) => items.map((row) => {
      const title = row.querySelector('h2')!;
      const box = title.getBoundingClientRect();
      const targets = [...row.querySelectorAll('button')].map((button) => button.getBoundingClientRect());
      return {
        room: title.parentElement!.getBoundingClientRect().width,
        lines: Math.round(box.height / parseFloat(getComputedStyle(title).lineHeight)),
        cutSideways: title.scrollWidth > title.clientWidth + 1,
        buttons: targets.length,
        smallest: Math.min(...targets.flatMap((b) => [b.width, b.height])),
        outside: targets.some((b) => b.left < 0 || b.right > document.documentElement.clientWidth),
        overTitle: targets.some((b) => b.left < box.right && b.right > box.left && b.top < box.bottom && b.bottom > box.top),
      };
    }));
    for (const [i, row] of seen.entries()) {
      const what = `row ${i + 1} at ${width}px`;
      expect(row.room, `${what}: the title's room`).toBeGreaterThanOrEqual(140);
      expect(row.cutSideways, `${what}: a title cut in the middle of a line`).toBe(false);
      expect(row.buttons, `${what}: buttons`).toBe(buttons);
      if (buttons === 0) continue;
      expect(row.smallest, `${what}: the smallest side of a button`).toBeGreaterThanOrEqual(44);
      expect(row.outside, `${what}: a button outside the page`).toBe(false);
      expect(row.overTitle, `${what}: a button over the title`).toBe(false);
    }
    expect(seen[0].lines, `the long title at ${width}px: lines`).toBe(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `sideways scroll at ${width}px`).toBeLessThanOrEqual(0);
  }
}

function managedRow(page: Page, title: string): Locator {
  return page.getByRole('listitem').filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });
}

/** The playlist name: English and Arabic fields (2026-11-11), or the single Name field the target may still have */
const nameField = (page: Page) => page.getByRole('textbox', { name: 'Name (English)' }).or(page.getByRole('textbox', { name: 'Name', exact: true })).first();

/** The Arabic video count the app shows (glossary): «مرئي واحد»، «مرئيان»، «٣ مرئيات»، «١١ مرئيًا»، «١٠٠ مرئي» */
function arabicVideoCount(n: number): string {
  const num = new Intl.NumberFormat('ar-u-nu-arab').format(n);
  switch (new Intl.PluralRules('ar').select(n)) {
    case 'zero': return 'لا توجد مرئيات';
    case 'one': return 'مرئي واحد';
    case 'two': return 'مرئيان';
    case 'few': return `${num} مرئيات`;
    case 'many': return `${num} مرئيًا`;
    default: return `${num} مرئي`;
  }
}

test.describe('Playlist manager', () => {
  test.use({ storageState: AUTH_STATE.single });
  test.beforeAll(async () => {
    test.skip(!(await playlistToolsDeployed()), 'The playlist editor pages are not deployed on the target yet (they land with the PR that adds them)');
  });

  test('PLAY-001 creates, renames, makes private and deletes a playlist (en)', async ({ page }) => {
    const title = tempName('Playlist');
    const renamed = `${title} v2`;
    try {
      await openManager(page);
      await expect(page.getByRole('heading', { level: 1, name: 'Manage Playlists' })).toBeVisible();

      await page.getByRole('link', { name: 'New playlist' }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'New playlist' })).toBeVisible();
      await fillStable(nameField(page), title);
      await page.getByRole('textbox', { name: 'Description (English)' }).or(page.getByLabel('Description', { exact: true })).first().fill('Created by an E2E test');
      await expect(page.getByRole('radio', { name: /^Public/ })).toBeChecked();
      await page.getByRole('button', { name: 'Create playlist' }).click();

      // The new playlist's editor
      await expect(page.getByTestId('playlist-editor')).toBeVisible({ timeout: 20000 });
      await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
      await expect.poll(async () => (await listChannelPlaylists(channelId())).some((p) => p.title === title)).toBe(true);

      // Rename + make private
      await expect(nameField(page)).toHaveValue(title);
      await nameField(page).fill(renamed);
      await page.getByRole('radio', { name: /^Private/ }).check();
      await page.getByTestId('playlist-details-save').click();
      await expect(page.getByText('Changes saved')).toBeVisible();

      await page.getByRole('link', { name: 'All playlists' }).click();
      const renamedRow = managedRow(page, renamed);
      await expect(renamedRow).toBeVisible({ timeout: PLAYLIST_LIST_TIMEOUT });
      await expect(renamedRow).toContainText('No videos');
      await expect(renamedRow).toContainText('Private');
      await expect(renamedRow.getByRole('link', { name: 'View playlist' })).toHaveAttribute('href', /^\/en\/playlist\/[\w-]+$/);

      // Delete (confirm dialog)
      await renamedRow.getByRole('button', { name: 'Delete playlist' }).click();
      await expect(page.getByTestId('playlist-delete-dialog')).toContainText(`Delete “${renamed}”? This cannot be undone.`);
      await page.getByTestId('playlist-delete-dialog-confirm').click();
      await expect(renamedRow).toHaveCount(0);
      await expect
        .poll(async () => {
          const { body } = await apiAs<{ data?: Array<{ title: string }> }>(owner, 'GET', `/api/playlists?channelId=${channelId()}&limit=100`);
          return (body.data ?? []).some((p) => p.title === renamed);
        })
        .toBe(false);
    } finally {
      await deletePlaylistsTitled(owner, channelId(), title);
    }
  });

  test('PLAY-002 rejects a blank name and keeps the playlist when deletion is dismissed', async ({ page }) => {
    const title = tempName('Keep');
    const { id } = await createPlaylist(owner, channelId(), { title });
    try {
      await page.goto(`/en/studio/${channelId()}/playlists/new`);
      await fillStable(nameField(page), '   ');
      await page.getByRole('button', { name: 'Create playlist' }).click();
      // (Next's route announcer is also role=alert)
      await expect(page.getByRole('alert').filter({ hasText: /Please enter a playlist name|Enter a name in English or Arabic\./ })).toBeVisible();
      await page.getByRole('button', { name: 'Cancel' }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Manage Playlists' })).toBeVisible();
      await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: PLAYLIST_LIST_TIMEOUT });

      const row = managedRow(page, title);
      await expect(row).toBeVisible();
      await row.getByRole('button', { name: 'Delete playlist' }).click();
      await page.getByTestId('playlist-delete-dialog-cancel').click();
      await expect(row).toBeVisible();
      expect((await listChannelPlaylists(channelId())).some((p) => p.id === id)).toBe(true);
    } finally {
      await deletePlaylistQuietly(owner, channelId(), id);
    }
  });

  test('PLAY-003 Arabic manager is translated and RTL', async ({ page }) => {
    await openManager(page, 'ar');
    await expectRtl(page);
    await expect(page.getByRole('heading', { level: 1, name: 'إدارة قوائم التشغيل' })).toBeVisible();
    await page.getByRole('link', { name: 'قائمة تشغيل جديدة' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'قائمة تشغيل جديدة' })).toBeVisible();
    // A name per language (2026-11-11), each with its own label
    await expect(page.getByRole('textbox', { name: 'الاسم (بالإنجليزية)', exact: true })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'الاسم (بالعربية)', exact: true })).toBeVisible();
    await expect(page.getByRole('radio', { name: /^عامة/ })).toBeChecked();
    await expect(page.locator('div[dir="rtl"]').filter({ has: page.getByRole('heading', { level: 1 }) }).first()).toBeVisible();
  });
});

test.describe('Playlist page - visitor', () => {
  test.use({ storageState: ANONYMOUS_STATE });

  test('PLAY-010 shows the playlist, its ordered videos and Play all (en)', async ({ page }) => {
    const lectures = ownChannel();
    const [playlist] = await listChannelPlaylists(lectures.id);
    const full = await apiGet<{ videoItems?: Array<{ id: string; title: string }> }>(`/api/playlists/${playlist.id}?includeVideos=true`);
    const items = full.videoItems ?? [];
    expect(items.length).toBeGreaterThan(0);

    await page.goto(`/en/playlist/${playlist.id}`);
    await expect(page.getByRole('heading', { level: 1, name: playlist.name })).toBeVisible();
    await expect(page.getByRole('link', { name: lectures.name, exact: true })).toHaveAttribute('href', `/en/channels/${lectures.id}`);
    await expect(page.getByText(`${items.length} videos`)).toBeVisible();
    await expect(page.getByText('Public', { exact: true })).toBeVisible();

    const list = page.getByRole('list').filter({ has: page.getByRole('heading', { level: 2 }) });
    await expect(list.getByRole('listitem')).toHaveCount(items.length);
    for (const [i, item] of items.entries()) {
      await expect(list.getByRole('listitem').nth(i).getByRole('heading', { level: 2 })).toHaveText(item.title);
      // Each row names its video's own channel
      await expect(list.getByRole('listitem').nth(i)).toContainText(lectures.name);
    }
    // Plays the playlist from its first video (watch page with the list queued)
    await expect(page.getByRole('link', { name: 'Play all' })).toHaveAttribute('href', `/en/video/${items[0].id}?list=${playlist.id}&index=0`);
    await expectImageShown(page.locator('aside img').first());
    await expectImageShown(list.getByRole('listitem').first().locator('img'));
    // Visitors get no owner controls
    await expect(page.getByRole('button', { name: 'Move up' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Remove from playlist' })).toHaveCount(0);
  });

  test('PLAY-013 channel Playlists tab cards show a cover image', async ({ page }) => {
    const lectures = ownChannel();
    await page.goto(`/en/channels/${lectures.id}?tab=playlists`);
    await page.getByTestId('tab-playlists').click().catch(() => undefined);
    const card = page.getByTestId('playlist-card').first();
    await expect(card).toBeVisible();
    await expectImageShown(card.locator('img'));
  });

  test('PLAY-011 Arabic playlist page is RTL with Arabic labels', async ({ page }) => {
    const lectures = ownChannel();
    const [playlist] = await listChannelPlaylists(lectures.id);
    // The page counts the videos a visitor can watch (videoItems, as PLAY-010), not every
    // id the record holds: deleted or private ones stay in `videos` but are not shown
    const full = await apiGet<{ videoItems?: Array<{ id: string }> }>(`/api/playlists/${playlist.id}?includeVideos=true`);
    const shown = (full.videoItems ?? []).length;
    expect(shown).toBeGreaterThan(0);
    await page.goto(`/ar/playlist/${playlist.id}`);
    await expectRtl(page);
    await expect(page.getByRole('heading', { level: 1, name: playlist.name })).toBeVisible();
    await expect(page.getByRole('link', { name: 'تشغيل الكل' })).toHaveAttribute('href', new RegExp(`^/ar/video/[\\w-]+\\?list=${playlist.id}&index=0$`));
    await expect(page.getByText(arabicVideoCount(shown), { exact: true })).toBeVisible();
    await expect(page.getByText('عامة', { exact: true })).toBeVisible();
  });

  for (const locale of ['en', 'ar'] as const) {
    test(`PLAY-014 titles have room on a phone (${locale})`, async ({ page }) => {
      const [playlist] = await listChannelPlaylists(ownChannel().id);
      await page.goto(`/${locale}/playlist/${playlist.id}`);
      await expectRoomyRows(page, 0);
    });
  }

  test('PLAY-012 unknown playlist is a real 404 page', async ({ page }) => {
    const response = await page.goto('/en/playlist/00000000-0000-0000-0000-000000000000');
    expect(response?.status()).toBe(404);
    await expect(page.getByTestId('not-found-page')).toBeVisible();
  });
});

test.describe('Playlist page - owner', () => {
  test.use({ storageState: AUTH_STATE.single });

  test('PLAY-020 owner reorders and removes videos', async ({ page }) => {
    const lectures = ownChannel();
    const videos = (await listPublicChannelVideos(lectures.id)).slice(0, 2);
    expect(videos.length).toBe(2);
    const { id } = await createPlaylist(owner, channelId(), { title: tempName('Order'), videoIds: videos.map((v) => v.id) });
    try {
      await page.goto(`/en/playlist/${id}`);
      const list = page.getByRole('list').filter({ has: page.getByRole('heading', { level: 2 }) });
      // The last two words of a title are kept together with a no-break space
      const titles = async () => (await list.getByRole('heading', { level: 2 }).allInnerTexts()).map((text) => text.replace(/\u00a0/g, ' '));
      await expect.poll(titles).toEqual([videos[0].title, videos[1].title]);
      await expect(list.getByRole('listitem').first().getByRole('button', { name: 'Move up' })).toBeDisabled();

      await clickUntil(list.getByRole('listitem').first().getByRole('button', { name: 'Move down' }), async () =>
        expect.poll(titles, { timeout: 5000 }).toEqual([videos[1].title, videos[0].title])
      );
      await expect
        .poll(async () => (await apiGet<{ videos: string[] }>(`/api/playlists/${id}`)).videos)
        .toEqual([videos[1].id, videos[0].id]);

      await list.getByRole('listitem').first().getByRole('button', { name: 'Remove from playlist' }).click();
      await page.getByTestId('playlist-remove-video-dialog-confirm').click();
      await expect.poll(titles).toEqual([videos[0].title]);
      await expect(page.getByText('1 video', { exact: true })).toBeVisible();
      await expect.poll(async () => (await apiGet<{ videos: string[] }>(`/api/playlists/${id}`)).videos).toEqual([videos[0].id]);
    } finally {
      await deletePlaylistQuietly(owner, channelId(), id);
    }
  });

  for (const locale of ['en', 'ar'] as const) {
    test(`PLAY-022 titles have room on a phone and the owner's buttons can be touched (${locale})`, async ({ page }) => {
      const { id } = await createPlaylist(owner, channelId(), { title: tempName('Phone rows'), videoIds: own.videos().slice(0, 2).map((v) => v.id) });
      try {
        await page.goto(`/${locale}/playlist/${id}`);
        await expect(page.getByTestId('playlist-video-actions').first()).toBeVisible();
        await expectRoomyRows(page, 3);
      } finally {
        await deletePlaylistQuietly(owner, channelId(), id);
      }
    });
  }

  test('PLAY-021 a private playlist is visible to its owner only', async ({ page, browser }) => {
    const title = tempName('Private');
    const { id } = await createPlaylist(owner, channelId(), { title, isPublic: false });
    try {
      await page.goto(`/en/playlist/${id}`);
      await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
      await expect(page.getByText('Private', { exact: true })).toBeVisible();
      await expect(page.getByText('This playlist has no videos yet')).toBeVisible();

      const anon = await browser.newContext({ storageState: ANONYMOUS_STATE, baseURL: test.info().project.use.baseURL });
      try {
        const anonPage = await anon.newPage();
        // Anonymous visitors get a real 404 (never 403, which would confirm the playlist exists)
        const anonResponse = await anonPage.goto(`/en/playlist/${id}`);
        expect(anonResponse?.status()).toBe(404);
        await expect(anonPage.getByTestId('not-found-page')).toBeVisible();
      } finally {
        await anon.close();
      }
    } finally {
      await deletePlaylistQuietly(owner, channelId(), id);
    }
  });
});
