/**
 * Studio Content > Videos: sort order, the category and language filters, and what a creator can do
 * with a scheduled video from the calendar (#773, lost with the old dashboard specs). Bulk edit is
 * release/bulk-rename-edit.spec.ts and release/bulk-rename-order.spec.ts.
 *
 * The run user's channel is shared with the other specs of the shard, so every list here is searched
 * by this file's own tag.
 */
import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { AUTH_STATE } from './test-utils/auth-state';
import { channelsOf } from './test-utils/channel-content';
import { createDisposableVideo, deleteVideoQuietly, getVideo, userApi, waitForReady, type E2EVideo } from './test-utils/e2e-videos';
import { getSchedule, scheduleVideoApi } from './test-utils/upload-studio';
import { ns } from './release/builders';
import { expectHydrated } from './release/web-session';

test.use({ storageState: AUTH_STATE.single });
// One worker runs this file's tests in order, so its own data (beforeAll) is made once
test.describe.configure({ mode: 'default' });

const videosPath = (query: string, locale: 'en' | 'ar' = 'en') => `/${locale}/studio/${channelsOf('single').main.id}/content/videos?${query}`;

/** The ids of the rows shown, in their order. */
const shownIds = (page: Page) =>
  page.getByTestId('studio-video-row').evaluateAll((rows) => rows.map((row) => row.querySelector('[data-video-id]')?.getAttribute('data-video-id')));

/** Opens one of the filter bar's menus, once the last one has closed: a click on a menu still closing opens nothing. */
async function openMenu(page: Page, trigger: 'studio-filter-sort' | 'studio-filter-add') {
  await expect(page.getByRole('menu')).toHaveCount(0);
  const button = page.getByTestId(trigger);
  await expectHydrated(button);
  await button.click();
}

/**
 * Gives a video its view count in the index the list sorts by: counting real views takes the hourly
 * rollup. The stack's SQL fast path (loopback only).
 */
async function setIndexedViews(videoId: string, views: number): Promise<void> {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(videoId)) throw new Error(`unsafe id for SQL: ${videoId}`);
  const body = `UPDATE content_ownership SET views = ${views} WHERE kind = 'video' AND id = '${videoId}'`;
  const res = await fetch('http://127.0.0.1:3190/__stack/d1/al-ummah-now-search', { method: 'POST', body });
  if (!res.ok) throw new Error(`set views of ${videoId}: ${res.status} ${await res.text()}`);
}

test.describe('Studio videos - sort and filters', () => {
  const tag = `List ${ns()} ${randomBytes(3).toString('hex')}`;
  const list = `status=all&q=${encodeURIComponent(tag)}`;

  /** Records only (no bytes): sort and filters read the record, not the encode. Made in this order. */
  const VIDEOS = [
    { key: 'banana', category: 'fiqh', language: 'ar', views: 5 },
    { key: 'apple', category: 'quran_tafsir', language: 'en', views: 1 },
    { key: 'cherry', category: 'fiqh', language: 'en', views: 9 },
  ] as const;
  type Key = (typeof VIDEOS)[number]['key'];
  const made: Partial<Record<Key, E2EVideo>> = {};
  const ids = (...keys: Key[]) => keys.map((key) => made[key]?.id);

  test.beforeAll(async () => {
    const u = userApi('single');
    const channelId = channelsOf('single').main.id;
    for (const { key, category, language, views } of VIDEOS) {
      const title = `${tag} ${key}`;
      // The batch route is the one that takes a language and a category at creation
      const res = await u.api.post<{ result?: Array<{ videoId?: string }> }>(
        '/api/videos/upload/batch/initiate',
        { videos: [{ title, fileSize: 1024, mimeType: 'video/mp4', isPublic: false, language }], sharedMetadata: { channelId, category } },
        { token: u.token, channelId },
      );
      const id = res.data.result?.[0]?.videoId;
      if (!id) throw new Error(`Batch initiate for "${title}" returned no video id`);
      made[key] = { id, title, channelId };
      await setIndexedViews(id, views);
    }
  });
  test.afterAll(async () => {
    for (const video of Object.values(made)) await deleteVideoQuietly('single', video);
  });

  test('sorts by date, views and title, kept in the URL and after a reload', async ({ page }) => {
    await page.goto(videosPath(list));
    await expect.poll(() => shownIds(page), { message: 'newest first is the default' }).toEqual(ids('cherry', 'apple', 'banana'));

    const sort = page.getByTestId('studio-filter-sort');
    for (const [value, order] of [
      ['oldest', ids('banana', 'apple', 'cherry')],
      ['views', ids('cherry', 'banana', 'apple')],
      ['title', ids('apple', 'banana', 'cherry')],
    ] as const) {
      await openMenu(page, 'studio-filter-sort');
      await page.getByTestId(`studio-sort-${value}`).click();
      await expect(sort).toHaveAttribute('data-sort', value);
      await expect.poll(() => shownIds(page), { message: `sorted by ${value}` }).toEqual(order);
      await expect(page).toHaveURL(new RegExp(`[?&]sort=${value}(&|$)`));
    }

    await page.reload();
    await expect(sort).toHaveAttribute('data-sort', 'title');
    await expect.poll(() => shownIds(page)).toEqual(ids('apple', 'banana', 'cherry'));
  });

  for (const locale of ['en', 'ar'] as const) {
    test(`filters by category and language, together and removed one by one (${locale})`, async ({ page }) => {
      await page.goto(videosPath(`${list}&sort=title`, locale));
      await expect.poll(() => shownIds(page)).toEqual(ids('apple', 'banana', 'cherry'));

      const pick = async (filter: 'category' | 'language', value: string) => {
        await openMenu(page, 'studio-filter-add');
        await page.getByTestId(`studio-filter-${filter}`).click();
        await page.getByTestId(`studio-filter-${filter}-${value}`).click();
        await expect(page.getByTestId(`studio-filter-chip-${filter}`)).toBeVisible();
      };

      await pick('category', 'fiqh');
      await expect.poll(() => shownIds(page), { message: 'fiqh only' }).toEqual(ids('banana', 'cherry'));
      await expect(page).toHaveURL(/[?&]category=fiqh(&|$)/);

      await pick('language', 'ar');
      await expect.poll(() => shownIds(page), { message: 'fiqh in Arabic only' }).toEqual(ids('banana'));
      await expect(page).toHaveURL(/[?&]language=ar(&|$)/);

      await page.getByTestId('studio-filter-remove-category').click();
      await pick('language', 'en');
      await expect.poll(() => shownIds(page), { message: 'English in any category' }).toEqual(ids('apple', 'cherry'));

      await page.getByTestId('studio-filter-remove-language').click();
      await expect.poll(() => shownIds(page), { message: 'no filter left' }).toEqual(ids('apple', 'banana', 'cherry'));
    });
  }
});

test.describe('Studio videos - scheduled calendar', () => {
  let video: E2EVideo | null = null;

  test.beforeEach(async () => {
    test.setTimeout(240_000);
    // Encoded: a video is Processing, not Scheduled, until it is ready
    video = await waitForReady('single', await createDisposableVideo('single', 'studio-calendar', { encode: true }));
    await scheduleVideoApi('single', video, 3);
  });
  test.afterEach(async () => {
    await deleteVideoQuietly('single', video);
    video = null;
  });

  const scheduled = (view: 'list' | 'calendar') => videosPath(`status=scheduled&view=${view}&q=${encodeURIComponent(video!.title)}`);

  /** The video's entry in the month it is scheduled in (three days ahead can be next month). */
  async function calendarEntry(page: Page) {
    const calendar = page.getByTestId('scheduled-calendar');
    await expect(calendar).toHaveAttribute('data-view', 'month');
    const when = new Date((await getSchedule('single', video!))!.scheduledPublishDate!);
    if (when.getMonth() !== new Date().getMonth()) await page.getByTestId('calendar-next').click();
    return calendar.locator(`[data-testid="calendar-event"][data-video-id="${video!.id}"]`);
  }

  for (const [action, notice, status] of [
    ['publishNow', 'Published.', 'published'],
    ['cancelSchedule', 'Schedule canceled.', 'drafts'],
  ] as const) {
    test(`a video on the calendar: ${action} takes it off the calendar`, async ({ page }) => {
      await page.goto(scheduled('calendar'));
      await expect(await calendarEntry(page)).toBeVisible();

      // The same videos as a list hold the row actions
      await page.getByTestId('view-switch-list').click();
      const row = page.getByTestId('studio-video-row');
      await expect(row).toHaveCount(1);
      await row.getByTestId('studio-video-actions').click();
      await page.getByTestId(`studio-video-action-${action}`).click();
      await expect(page.getByRole('status').filter({ hasText: notice })).toBeVisible();

      await expect.poll(async () => (await getVideo(userApi('single'), video!.id))?.isPublic).toBe(action === 'publishNow');
      await expect.poll(async () => (await getSchedule('single', video!))?.status ?? 'none').not.toBe('scheduled');
      await page.goto(scheduled('calendar'));
      await expect(page.getByTestId('studio-videos-empty')).toBeVisible();
      await page.goto(videosPath(`status=${status}&q=${encodeURIComponent(video!.title)}`));
      await expect.poll(() => shownIds(page), { message: `listed under ${status}` }).toEqual([video!.id]);
    });
  }

  test('a calendar entry opens the editor, with Publish now and Cancel in its schedule', async ({ page }) => {
    await page.goto(scheduled('calendar'));
    await (await calendarEntry(page)).click();
    await expect(page).toHaveURL(new RegExp(`/content/videos/${video!.id}/edit$`));
    // What the two buttons do is 43-video-edit-schedule (SCHED-201, SCHED-202)
    await expect(page.getByTestId('edit-schedule-publish-now')).toBeVisible();
    await expect(page.getByTestId('edit-schedule-cancel')).toBeVisible();
  });
});
