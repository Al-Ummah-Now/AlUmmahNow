/**
 * Release regression: editing on the deployed site. A creator changes a video's titles (English and Arabic) and tags in
 * the Studio editor, then adds one tag to two videos with the bulk edit. What the local stack can't show: the deployed
 * site, API and databases saving an edit together. The fields one by one are studio-video-editor, studio-tag-box and
 * bulk-rename-edit.
 *
 * The two videos are records without a file, so nothing is uploaded or encoded. The creator, the channel and both
 * videos are deleted afterwards.
 */
import { expect } from '@playwright/test';
import { workerAdminPage } from './admin-session';
import { test } from './builders';
import { target } from './targets';
import { apiFetch, expectHydrated } from './web-session';

// Signs a user up through the auth server: traces would hold the password and code
test.use({ trace: 'off', video: 'off' });

interface Saved {
  title?: string;
  titleLocalized?: { en?: string; ar?: string };
  tags?: string[];
}

test('a creator edits titles and tags, then adds a tag to two videos at once, on the deployed site', async ({ browser, ownData }) => {
  test.setTimeout(180_000);
  // The worker's tier admin signs in while the creator signs up, not after
  const [creator] = await Promise.all([ownData.createCreator(browser, 'video-edit'), workerAdminPage()]);
  const channelId = creator.channelIds[0]!;
  /** What the API has for a video now: titles, and tags in any order */
  const saved = async (id: string) => {
    const res = await apiFetch(creator.user, `/api/videos/${id}`, { headers: { channelId } });
    if (!res.ok) return `GET /api/videos/${id} answered ${res.status}`;
    const body = (await res.json()) as { result?: { video?: Saved }; data?: Saved } & Saved;
    const video = body.result?.video ?? body.data ?? body;
    return { en: video.titleLocalized?.en ?? video.title, ar: video.titleLocalized?.ar, tags: [...(video.tags ?? [])].sort() };
  };
  const SOON = { timeout: 30_000 };

  const stamp = Date.now().toString(36);
  const en = `Edited on the site ${stamp}`;
  const ar = `عنوان بعد التعديل ${stamp}`;
  const tags = [`first ${stamp}`, `second ${stamp}`];
  const added = `added ${stamp}`;

  const context = await browser.newContext({ storageState: creator.state });
  try {
    await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web, sameSite: 'Lax' }]);
    const page = await context.newPage();
    const videos = `${target().web}/en/studio/${channelId}/content/videos`;
    const chips = page.getByTestId('video-edit-tags-tag');
    // Studio's first load, while the videos are made
    const [first, second] = await Promise.all([
      ...['First', 'Second'].map((name) => ownData.initiateVideo(creator.user, channelId, { title: `${name} before editing`, size: 1024, isPublic: false })),
      page.goto(videos).then(() => undefined),
    ]);

    await test.step('titles and tags in the editor', async () => {
      await page.goto(`${videos}/${first!.id}/edit`);
      await expectHydrated(page.getByTestId('video-edit-title-en'));
      await expect(page.getByTestId('video-edit-title-en')).toHaveValue('First before editing');
      await page.getByTestId('video-edit-title-en').fill(en);
      await page.getByTestId('video-edit-title-ar').fill(ar);
      for (const tag of tags) {
        await page.getByTestId('video-edit-tags').fill(tag);
        await page.getByTestId('video-edit-tags').press('Enter');
      }
      await expect(chips).toHaveText(tags);
      await page.getByTestId('video-edit-save').click();
      // Saved: back on the Videos list
      await expect(page.getByTestId('studio-video-select')).toHaveCount(2, SOON);
      await expect.poll(() => saved(first!.id), SOON).toEqual({ en, ar, tags });
    });

    await test.step('one tag added to both videos', async () => {
      await expectHydrated(page.getByTestId('studio-select-all'));
      await page.getByTestId('studio-select-all').check();
      await page.getByTestId('studio-bulk-bar').getByTestId('studio-bulk-edit').click();
      await page.getByTestId('bulk-edit-tick-tags').check();
      await page.getByTestId('bulk-edit-tags').fill(added);
      await page.getByTestId('bulk-edit-tags').press('Enter');
      await expect(page.getByTestId('bulk-edit-tags-tag')).toHaveText([added]);
      await page.getByTestId('bulk-edit-review').click();
      await expect(page.getByTestId('bulk-edit-confirm-tags')).toHaveAttribute('data-changes', 'true');
      await expect(page.getByTestId('bulk-edit-confirm-title')).toHaveAttribute('data-changes', 'false');
      await page.getByTestId('bulk-edit-apply').click();
      const result = page.getByTestId('bulk-edit-result');
      await expect(result).toHaveAttribute('data-succeeded', '2', SOON);
      await expect(result).toHaveAttribute('data-failed', '0');
      // Added to the tags that were there, and nothing else changed
      await expect.poll(() => saved(first!.id), SOON).toEqual({ en, ar, tags: [added, ...tags] });
      await expect.poll(() => saved(second!.id), SOON).toMatchObject({ en: 'Second before editing', tags: [added] });
    });

    await test.step('the editor shows what was saved', async () => {
      await page.goto(`${videos}/${first!.id}/edit`);
      await expect(page.getByTestId('video-edit-title-en')).toHaveValue(en, SOON);
      await expect(page.getByTestId('video-edit-title-ar')).toHaveValue(ar);
      await expect(chips).toHaveCount(3);
      await expect(chips.filter({ hasText: added })).toBeVisible();
    });
  } finally {
    await context.close();
  }
});
