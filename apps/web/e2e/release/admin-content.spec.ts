/**
 * Release regression: platform content management in admin-web. A creator
 * (its own sink user) makes a channel and a video; an admin (another sink
 * user, promoted) finds both, edits them, suspends the channel (the public
 * API stops serving it once the queued cascade finishes), unsuspends it and
 * deletes the video and the channel. Admin deletes are soft deletes: the item
 * is hidden at once (admin lists, public API) and the hourly cleanup erases it
 * 30 days later, so the run checks the hiding, not the purge. Whatever is left
 * is removed by the creator in `finally`, so a failed run leaves nothing behind.
 *
 * Runs in Chrome, Firefox and WebKit (playwright.release.config.ts).
 */
import { test, expect, type Locator, type Page } from '@playwright/test';
import { promoteToAdmin } from './sink';
import { sinkEmail, target } from './targets';
import { apiFetch, completeRegistration, createProfile, signUpOnWeb, type WebUser, submitPasswordSignIn } from './web-session';
import { grantCreatorTier } from './creator-tier';
import { fetchRetry } from './net';
import { belowSave, dialogFrame, saveFrames } from './save-ends-page-rule';


// Signs users in through the auth server: traces would hold the password and code
test.use({ trace: 'off' });

// Queued cascades (suspend, unsuspend, the delete's hide) walk the channel's items: allow them a couple of minutes
const JOB_TIMEOUT = 120000;
/** admin-web content.queued (en): the answer to every queued action */
const QUEUED_NOTICE = 'Queued. It runs in the background';
/** admin-web deleted.movedToBin (en): the answer to a soft delete */
const DELETED_NOTICE = 'It can be restored from Recently deleted';

async function signInAsAdmin(page: Page, prefix: string): Promise<void> {
  const email = sinkEmail(prefix);
  await gotoDom(page, `${target().adminWeb}/login`);
  await expect(page).toHaveURL(new RegExp(`^${target().auth}`), { timeout: 30000 });
  await completeRegistration(page, email);
  await expect(page).toHaveURL(`${target().adminWeb}/access-denied`, { timeout: 30000 });
  await promoteToAdmin(email);
  // New tokens carry the role: drop every session and sign in from scratch
  await page.context().clearCookies();
  await gotoDom(page, `${target().adminWeb}/login`);
  await expect(page).toHaveURL(new RegExp(`^${target().auth}`), { timeout: 30000 });
  await submitPasswordSignIn(page, email);
  await expect(page).toHaveURL(`${target().adminWeb}/dashboard`, { timeout: 30000 });
}

async function createChannel(user: WebUser, name: string): Promise<string> {
  // Creating channels depends on the creator tier: an admin makes the owner a Creator (channel members upload under it)
  await grantCreatorTier(user);
  const res = await apiFetch(user, '/api/channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, description: 'Created by the release E2E suite', isMain: true }),
  });
  const text = await res.text();
  expect(res.status, `POST /api/channels: ${text}`).toBeLessThan(300);
  const id = (JSON.parse(text) as { result?: { channel?: { id?: string } } }).result?.channel?.id;
  expect(id, 'channel create returned no id').toBeTruthy();
  return id as string;
}

/** A video record (upload started, no file sent): enough for the admin pages. fileSize and mimeType are required by the initiate schema. */
async function createVideo(user: WebUser, channelId: string, title: string): Promise<string> {
  const res = await apiFetch(user, '/api/videos/upload/initiate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', channelId },
    body: JSON.stringify({ title, description: 'Created by the release E2E suite', isPublic: true, fileSize: 1024, mimeType: 'video/mp4' }),
  });
  const text = await res.text();
  expect(res.status, `POST /api/videos/upload/initiate: ${text}`).toBeLessThan(300);
  const id = (JSON.parse(text) as { result?: { videoId?: string } }).result?.videoId;
  expect(id, 'upload initiate returned no video id').toBeTruthy();
  return id as string;
}

const publicStatus = async (path: string) => (await fetchRetry(`${target().api}${path}`, { cache: 'no-store' })).status;

/**
 * Waits until the page's jobs panel stops re-reading the page (no job in
 * progress, so no router.refresh every 3s): the next page load is not
 * raced by a refresh of the page being left.
 */
async function jobsIdle(page: Page): Promise<void> {
  await expect(page.locator('[data-testid="jobs-panel"] [data-active="true"]'), 'a job is still running on this page').toHaveCount(0, { timeout: JOB_TIMEOUT });
}

/**
 * page.goto that waits for the DOM only and survives the app navigating on its own: the page
 * being left can still hard-navigate (a jobs panel refreshing a just-purged record), and the
 * session refresh redirects through /api/auth/refresh back to the same URL. WebKit reports
 * either as an interrupted navigation, Firefox as NS_BINDING_ABORTED (Chromium folds them in);
 * settle and go again.
 */
async function gotoDom(page: Page, url: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      return;
    } catch (error) {
      if (attempt >= 3 || !/interrupted by another navigation|NS_BINDING_ABORTED/.test(String(error))) throw error;
      await page.waitForLoadState('domcontentloaded').catch(() => undefined);
    }
  }
}

/** Opens a filtered list and waits until the item is in the admin index. */
async function findInList(page: Page, url: string, row: ReturnType<Page['locator']>): Promise<void> {
  await jobsIdle(page);
  await expect
    .poll(
      async () => {
        await gotoDom(page, url);
        return row.count();
      },
      { message: `not listed at ${url}`, timeout: 60000, intervals: [2000, 5000] },
    )
    .toBeGreaterThan(0);
}

/**
 * Waits for the newest job of a kind on the detail page to finish. No reloads:
 * the jobs panel re-reads the page every 3s while a job runs, which is what an
 * admin sees (and reloading on top of that crashed WebKit's page).
 */
async function expectJobSucceeded(page: Page, kind: string, count = 1): Promise<void> {
  const items = page.locator(`[data-testid="job-item"][data-job-kind="${kind}"]`);
  // The newest is listed first; `count` waits for this action's job when an earlier one of the kind is listed
  await expect(items.nth(count - 1)).toBeVisible({ timeout: 30000 });
  const item = items.first();
  await expect
    .poll(
      async () => {
        const status = await item.getAttribute('data-job-status');
        if (status === 'failed') throw new Error(`${kind} job failed: ${await item.innerText()}`);
        return status;
      },
      { message: `${kind} job did not finish`, timeout: JOB_TIMEOUT, intervals: [3000] },
    )
    .toBe('succeeded');
}

/**
 * Opens an admin detail page and waits until React has hydrated its actions
 * panel: a fill or click before that is lost (hydration resets the field), which
 * left Save disabled. React marks the DOM nodes it owns with __reactFiber keys.
 */
async function openDetail(page: Page, path: string, actionsTestId: string): Promise<void> {
  await gotoDom(page, `${target().adminWeb}${path}`);
  await page.waitForFunction(
    (id) => {
      const el = document.querySelector(`[data-testid="${id}"]`);
      return !!el && Object.keys(el).some((k) => k.startsWith('__reactFiber'));
    },
    actionsTestId,
    { timeout: 45000 },
  );
}

/** `answer`: what shows once the action is done, when the page drops its action panel (a deleted channel); default the queued notice. */
async function confirm(page: Page, testId: string, opts: { reason?: string; typed?: boolean; answer?: Locator } = {}): Promise<void> {
  await page.getByTestId(testId).click();
  const dialog = page.getByTestId(`${testId}-dialog`);
  await expect(dialog).toBeVisible();
  if (opts.reason) await dialog.getByTestId(`${testId}-reason`).fill(opts.reason);
  if (opts.typed) {
    const input = dialog.getByTestId(`${testId}-typed`);
    await input.fill((await input.getAttribute('data-confirm')) ?? '');
  }
  await dialog.getByTestId(`${testId}-confirm`).click();
  // The form's submit closes the dialog and starts the action
  await expect(dialog, `${testId}: the confirm did not submit`).toBeHidden();
  // This action's own answer (an earlier "Saved" may still be on screen): the queued notice, or its error
  const queued = opts.answer ?? page.getByTestId('content-action-message').filter({ hasText: QUEUED_NOTICE });
  const error = page.getByTestId('content-action-error');
  await expect(queued.or(error).first(), `${testId}: no answer from the action`).toBeVisible({ timeout: 30000 });
  if (await error.first().isVisible()) throw new Error(`${testId} failed: ${await error.first().innerText()}`);
}

/**
 * Owner rule (2026-12-20): a Save is the end of its page. The item's page has no Save of its own (each action acts at
 * once) and its editor, a dialog, ends at its Save. With SAVE_ENDS_PAGE_REVIEW_SHOTS set: frames, en and ar, desktop
 * and phone, dark.
 */
async function expectSaveLast(page: Page, path: string, actionsTestId: string, editor: string): Promise<void> {
  const shots = process.env.SAVE_ENDS_PAGE_REVIEW_SHOTS;
  const before = page.viewportSize();
  const looks = shots ? (['en', 'ar'] as const).flatMap((locale) => ([['desktop', 1440, 960], ['phone', 390, 844]] as const).map(([layout, width, height]) => ({ locale, layout, width, height }))) : [null];
  for (const look of looks) {
    if (look) {
      await page.context().addCookies([{ name: 'admin_locale', value: look.locale, url: target().adminWeb }, { name: 'admin_theme', value: 'dark', url: target().adminWeb }]);
      await page.setViewportSize(look);
    }
    await openDetail(page, path, actionsTestId);
    expect.soft((await belowSave(page)).problems, path).toEqual([]);
    const name = look && `admin-${editor}-${look.locale}-${look.layout}`;
    if (name) await saveFrames(page, shots!, name);
    await page.getByTestId(`${editor}-open`).click();
    await expect(page.getByTestId(`${editor}-dialog`)).toBeVisible();
    expect.soft(await belowSave(page, 'dialog'), `${path} ${editor}`).toEqual({ saves: 1, problems: [] });
    if (name) await dialogFrame(page, shots!, name);
    await page.getByTestId(`${editor}-close`).click();
  }
  if (shots) {
    await page.context().addCookies([{ name: 'admin_locale', value: 'en', url: target().adminWeb }]);
    if (before) await page.setViewportSize(before);
    await openDetail(page, path, actionsTestId);
  }
}

/**
 * The preview of a video nobody can play yet says so inside its frame. As a line under the frame it moved the page
 * 28 px down when the stream failed: a press on Edit that started before and ended after was no click on the button,
 * so the editor did not open (run 51396201956). Browsers that play HLS themselves (Safari, new Chrome) never load the
 * script player that reports the failure, so the page shows no message there; asked the way VideoPlayer asks.
 */
async function expectPreviewKeepsItsPlace(page: Page): Promise<void> {
  const playsHls = await page.getByTestId('video-player').evaluate((video) => (video as HTMLVideoElement).canPlayType('application/vnd.apple.mpegurl') !== '');
  if (playsHls) return;
  const failed = page.getByTestId('video-preview-failed');
  await expect(failed).toBeVisible({ timeout: 30000 });
  const [frame, video, message] = await Promise.all([page.getByTestId('video-preview'), page.getByTestId('video-player'), failed].map((el) => el.boundingBox()));
  expect(frame?.height, 'the preview grew when its stream failed').toBeCloseTo(video?.height ?? 0, 0);
  expect(message, 'the message is not on the frame').toEqual(video);
}

test.describe('Release: admin content management', () => {
  test.describe.configure({ retries: 0 });

  test('an admin finds, edits, suspends, unsuspends and deletes a channel and its video', async ({ page, browser }, testInfo) => {
    test.skip(!process.env.TEST_PROMOTE_SECRET, 'TEST_PROMOTE_SECRET is not set: cannot create an admin user');
    // Two sign-ups, three queued jobs and index polling: longer than the suite's default
    test.setTimeout(360000);
    const tag = `${testInfo.project.name}-${Date.now().toString(36)}`;

    const creatorContext = await browser.newContext();
    const creatorPage = await creatorContext.newPage();
    const creator = await signUpOnWeb(creatorPage, 'rel-content-owner');
    // The creator works through the API (bearer token) from here on. Its page sat
    // on the videos home, whose hero and card previews keep playing video for
    // the whole test: on Linux WebKit the admin page then crashed on navigation
    // ("page.goto: Page crashed", earlier "page.reload: Page crashed").
    await creatorPage.close();
    await createProfile(creator);
    const channelId = await createChannel(creator, `Release E2E content ${tag}`);
    const videoTitle = `Release E2E content video ${tag}`;
    const videoId = await createVideo(creator, channelId, videoTitle);

    try {
      await signInAsAdmin(page, 'rel-content-admin');

      // Find the channel and open it
      const channelRow = page.locator(`[data-testid="channel-row"][data-channel-id="${channelId}"]`);
      await findInList(page, `${target().adminWeb}/channels?q=${encodeURIComponent(channelId)}`, channelRow);
      const channelPath = `/channels/${encodeURIComponent(channelId)}`;
      await openDetail(page, channelPath, 'channel-actions');
      await expect(page.getByTestId('channel-detail')).toHaveAttribute('data-channel-id', channelId);

      // Edit (bilingual EN + AR)
      const nameAr = `قناة اختبار الإصدار ${tag}`;
      const description = `Edited by the admin E2E ${tag}`;
      const descriptionAr = `وصف اختبار الإصدار ${tag}`;
      await page.getByTestId('channel-edit-open').click();
      await page.getByTestId('channel-edit-name-ar').fill(nameAr);
      await page.getByTestId('channel-edit-description').fill(description);
      await page.getByTestId('channel-edit-description-ar').fill(descriptionAr);
      await page.getByTestId('channel-edit-save').click();
      await expect(page.getByTestId('content-action-message')).toBeVisible();
      await openDetail(page, channelPath, 'channel-actions');
      await page.getByTestId('channel-edit-open').click();
      await expect(page.getByTestId('channel-edit-name-ar')).toHaveValue(nameAr);
      await expect(page.getByTestId('channel-edit-description')).toHaveValue(description);
      await expect(page.getByTestId('channel-edit-description-ar')).toHaveValue(descriptionAr);
      await page.getByTestId('channel-edit-close').click();
      await expectSaveLast(page, channelPath, 'channel-actions', 'channel-edit');

      // Suspend: hidden publicly at once, the cascade to its videos runs as a job
      expect(await publicStatus(`/api/channels/${channelId}`), 'public channel before suspend').toBe(200);
      await confirm(page, 'channel-suspend', { reason: 'Release E2E suspend' });
      await expect(page.getByTestId('channel-suspended-banner')).toBeVisible();
      await expectJobSucceeded(page, 'channel.sync-holds');
      await expect.poll(() => publicStatus(`/api/channels/${channelId}`), { message: 'suspended channel still public', timeout: 30000 }).toBe(404);

      // Unsuspend: public again
      await page.getByTestId('channel-unsuspend').click();
      await expect(page.getByTestId('channel-suspended-banner')).toHaveCount(0);
      // Its cascade is a second sync-holds job; leaving the page waits for it (jobsIdle)
      await expectJobSucceeded(page, 'channel.sync-holds', 2);
      await expect.poll(() => publicStatus(`/api/channels/${channelId}`), { message: 'unsuspended channel not public', timeout: 30000 }).toBe(200);

      // The video: find, edit, delete
      const videoRow = page.locator(`[data-testid="video-row"][data-video-id="${videoId}"]`);
      await findInList(page, `${target().adminWeb}/videos?q=${encodeURIComponent(videoId)}`, videoRow);
      await openDetail(page, `/videos/${encodeURIComponent(videoId)}`, 'video-actions');
      await expect(page.getByTestId('video-detail')).toBeVisible();
      await expectPreviewKeepsItsPlace(page);
      const newTitle = `${videoTitle} (edited)`;
      const newTitleAr = `مرئي اختبار الإصدار ${tag}`;
      await page.getByTestId('video-edit-open').click();
      await page.getByTestId('video-edit-title').fill(newTitle);
      await page.getByTestId('video-edit-title-ar').fill(newTitleAr);
      await page.getByTestId('video-edit-save').click();
      await expect(page.getByTestId('video-title')).toHaveText(newTitle, { timeout: 30000 });
      await openDetail(page, `/videos/${encodeURIComponent(videoId)}`, 'video-actions');
      await page.getByTestId('video-edit-open').click();
      await expect(page.getByTestId('video-edit-title-ar')).toHaveValue(newTitleAr);
      await page.getByTestId('video-edit-close').click();
      await expectSaveLast(page, `/videos/${encodeURIComponent(videoId)}`, 'video-actions', 'video-edit');
      // A soft delete: the page re-reads the video and shows it as deleted (its action panel, with the
      // short-lived success message, is dropped for a deleted video), with the way to restore it
      await confirm(page, 'video-delete', {
        typed: true,
        answer: page.getByTestId('content-action-message').filter({ hasText: DELETED_NOTICE }).or(page.getByTestId('video-deleted')),
      });
      await expect(page.getByTestId('video-deleted')).toBeVisible({ timeout: 30000 });
      await jobsIdle(page);
      // Hidden at once: it leaves the admin list and the public API
      await expect
        .poll(
          async () => {
            await gotoDom(page, `${target().adminWeb}/videos?q=${encodeURIComponent(videoId)}`);
            return videoRow.count();
          },
          { message: 'deleted video is still listed', timeout: 60000, intervals: [3000] },
        )
        .toBe(0);
      expect(await publicStatus(`/api/videos/${videoId}`), 'deleted video still public').toBe(404);

      // Delete the channel
      await openDetail(page, channelPath, 'channel-actions');
      // A deleted channel's page shows the deleted notice instead of its action panel
      await confirm(page, 'channel-delete', { typed: true, answer: page.getByTestId('channel-deleted') });
      await expect(page.getByTestId('channel-deleted')).toBeVisible({ timeout: 30000 });
      // The soft delete queues the hide cascade (its videos and playlists); the purge waits 30 days
      await expectJobSucceeded(page, 'channel.sync-holds', 3);
      expect(await publicStatus(`/api/channels/${channelId}`), 'deleted channel still public').toBe(404);
    } finally {
      // Self-cleaning: whatever the admin did not delete, the creator does
      await apiFetch(creator, `/api/videos/${videoId}/permanent`, { method: 'DELETE', headers: { channelId } }).catch(() => undefined);
      await apiFetch(creator, `/api/channels/${channelId}`, { method: 'DELETE', headers: { channelId } }).catch(() => undefined);
      await creatorContext.close();
    }
  });
});
