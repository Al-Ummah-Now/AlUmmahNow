/**
 * Media pipeline › Processing, Retry processing (owner 2026-12-01: "Retry processing currently does nothing"):
 *
 * - PROC-01 a selected row's Retry answers per video, on the page, at once: an R2 transcode that failed with the
 *   original kept is queued again (the record's transcode is queued, not failed), an upload that never arrived says
 *   it waits for the upload, and a failed video with no file kept says it needs the uploader. Each row's status and
 *   next step are words; Bunny, the R2 job and the check loop sit in Details.
 * - PROC-02 with nothing selected the bulk bar is hidden and "Retry all in this view" asks first with its count;
 *   cancelling runs nothing. The chips apply at once and keep the query.
 *
 * Data: one throwaway channel and three video records (upload initiated, no file) made by the seeded super admin,
 * two of them turned into failed transcodes through the stack's R2 fast path; all deleted afterwards with the kept
 * original's manifest. Local stack only, Chromium only.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { adminApi, readTokens } from './support/api';
import { accounts, LOCAL_RUN_ROLES, LOCAL_STACK, RUN_ID, VIDEOS_API_URL } from './support/env';
import { ensureVideosProfile } from './support/profiles';
import { stackR2 } from './support/local-stack';
import { setPreferences, waitForHydration } from './support/ui';

const ORIGINALS = 'al-ummah-now-media-originals';
/** shared-types originalManifestKey (the suite imports nothing outside e2e/) */
const originalManifestKey = (id: string) => `src/${id}/manifest.json`;
const superToken = () => readTokens().superadmin;
let channelId = '';
const ids = { queued: '', waiting: '', noFile: '' };
/** The records as initiate made them: put back before the delete, so it removes their Bunny copies too */
const originals: Record<string, Record<string, unknown>> = {};

async function videosApi(path: string, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${VIDEOS_API_URL}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${superToken()}`, 'content-type': 'application/json', ...(init.headers as Record<string, string>) },
  });
  const text = await res.text();
  try {
    return { status: res.status, body: text ? JSON.parse(text) : {} };
  } catch {
    return { status: res.status, body: { error: text.slice(0, 200) } };
  }
}

async function record(id: string): Promise<Record<string, unknown>> {
  const res = await stackR2('GET', 'videos', id);
  expect(res.ok, `video record ${id}`).toBe(true);
  return (await res.json()) as Record<string, unknown>;
}

/** Turns an initiated upload into one whose R2 transcode failed, with no Bunny copy to fall back on. */
async function failTranscode(id: string) {
  const at = new Date(Date.now() - 60 * 60_000).toISOString();
  const video = await record(id);
  originals[id] = video;
  const res = await stackR2('PUT', 'videos', id, {
    ...video,
    uploadStatus: 'failed',
    bunnyRemoved: { at, libraryId: 0, guid: id },
    r2: { status: 'failed', jobId: `e2e-${id}`, queuedAt: at, failedAt: at, attempts: 3, error: 'ffmpeg exited with code 1' },
  });
  expect(res.ok, `fail ${id}`).toBe(true);
}

const row = (page: Page, id: string) => page.locator(`[data-testid="processing-row"][data-video-id="${id}"]`);

/** The list reads the ownership index the API writes on initiate: reload until all three rows are listed. */
async function openWithRows(page: Page) {
  await expect
    .poll(
      async () => {
        await page.goto('/media/processing?status=stuck');
        await expect(page.getByTestId('media-processing')).toBeVisible();
        let n = 0;
        for (const id of Object.values(ids)) n += await row(page, id).count();
        return n;
      },
      { message: 'the three videos are listed', timeout: 90_000, intervals: [2_000, 5_000] },
    )
    .toBe(3);
}

test.describe('processing retry', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async ({}, testInfo) => {
    test.skip(!LOCAL_STACK, 'turns records into failed transcodes through the local stack R2 fast path');
    test.skip(testInfo.project.name !== 'chromium', 'One project only: the tests change their own videos');
    const tag = `${RUN_ID || 'local'}-${Date.now().toString(36)}`;
    // The local stack's super admin is this job's own account: it needs a videos profile to own channels
    if (LOCAL_RUN_ROLES) await ensureVideosProfile(superToken(), accounts.superadmin.email, 'Admin E2E super admin');
    const access = await videosApi('/api/me/creator');
    const termsVersion = (access.body.result as { termsVersion?: string } | undefined)?.termsVersion;
    if (termsVersion) await videosApi('/api/me/creator/terms', { method: 'POST', body: JSON.stringify({ version: termsVersion }) });
    const channel = await videosApi('/api/channels', { method: 'POST', body: JSON.stringify({ name: `E2E retry ${tag}`, description: '[e2e-admin] processing retry', isMain: false }) });
    channelId = String((channel.body.result as { channel?: { id?: string } } | undefined)?.channel?.id ?? '');
    expect(channelId, `channel create -> ${channel.status}`).toBeTruthy();
    for (const key of Object.keys(ids) as (keyof typeof ids)[]) {
      const video = await videosApi('/api/videos/upload/initiate', {
        method: 'POST',
        headers: { channelId },
        body: JSON.stringify({ title: `E2E retry ${key} ${tag}`, description: '[e2e-admin] processing retry', isPublic: false, fileSize: 1024, mimeType: 'video/mp4' }),
      });
      ids[key] = String((video.body.result as { videoId?: string } | undefined)?.videoId ?? '');
      expect(ids[key], `upload initiate ${key} -> ${video.status}`).toBeTruthy();
    }
    await failTranscode(ids.queued);
    await failTranscode(ids.noFile);
    // The stack's initiate already marks the upload as started: this one never got a byte
    const waiting = await record(ids.waiting);
    originals[ids.waiting] = waiting;
    expect((await stackR2('PUT', 'videos', ids.waiting, { ...waiting, uploadStatus: 'initiated' })).ok).toBe(true);
    // The kept original the transcoder reads (docs/media-delivery/ORIGINALS.md): only its manifest is looked at
    expect((await stackR2('PUT', ORIGINALS, originalManifestKey(ids.queued), { videoId: ids.queued, parts: [] })).ok).toBe(true);
  });

  test.afterAll(async () => {
    if (ids.queued) await stackR2('DELETE', ORIGINALS, originalManifestKey(ids.queued)).catch(() => undefined);
    for (const [id, video] of Object.entries(originals)) await stackR2('PUT', 'videos', id, video).catch(() => undefined);
    for (const id of Object.values(ids)) if (id) await videosApi(`/api/videos/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { channelId } }).catch(() => undefined);
    if (channelId) await adminApi(`/api/content/channels/${encodeURIComponent(channelId)}`, { method: 'DELETE', token: superToken() }).catch(() => undefined);
  });

  test('PROC-01 Retry answers per video on the page: queued again, or why not', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await openWithRows(page);

    // One status in words and one next step per row
    await expect(row(page, ids.queued)).toHaveAttribute('data-state', 'failed');
    await expect(row(page, ids.queued)).toHaveAttribute('data-step', 'retry');
    await expect(row(page, ids.waiting)).toHaveAttribute('data-state', 'waiting_upload');
    await expect(row(page, ids.queued).getByTestId('processing-state')).toContainText('Failed');
    await expect(row(page, ids.waiting).getByTestId('processing-state')).toContainText('Waiting for upload');

    // Nothing selected: no bulk bar
    await expect(page.getByTestId('processing-bulk')).toBeHidden();
    for (const id of Object.values(ids)) {
      const box = row(page, id).getByTestId('processing-select');
      await waitForHydration(box);
      await box.check();
    }
    await expect(page.getByTestId('processing-bulk')).toBeVisible();
    await page.getByTestId('processing-retry').click();

    const outcomes = page.getByTestId('processing-outcomes');
    await expect(outcomes).toBeVisible({ timeout: 30_000 });
    const line = (id: string) => outcomes.locator(`[data-testid="processing-outcome-line"][data-video-id="${id}"]`);
    await expect(line(ids.queued)).toHaveAttribute('data-outcome', 'transcode_queued');
    await expect(line(ids.queued)).toContainText('Queued again');
    await expect(line(ids.waiting)).toHaveAttribute('data-outcome', 'waiting_upload');
    await expect(line(ids.noFile)).toHaveAttribute('data-outcome', 'needs_upload');

    // The retried transcode is really queued again; the others are unchanged
    const queued = await record(ids.queued);
    expect((queued.r2 as { status?: string } | undefined)?.status, 'R2 transcode after Retry').not.toBe('failed');
    expect(queued.uploadStatus).toBe('processing');
    expect(((await record(ids.noFile)).r2 as { status?: string }).status).toBe('failed');
    expect((await record(ids.waiting)).uploadStatus).toBe('initiated');

    // Each row keeps its own answer after the list refreshes
    await expect(row(page, ids.noFile).getByTestId('processing-outcome')).toHaveAttribute('data-outcome', 'needs_upload');
  });

  test('PROC-02 nothing selected: Retry all asks with its count; the chips apply at once', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await openWithRows(page);
    await expect(page.getByTestId('processing-bulk')).toBeHidden();

    const retryAll = page.getByTestId('processing-retry-all');
    await waitForHydration(retryAll);
    await retryAll.click();
    const dialog = page.getByTestId('processing-retry-all-confirm-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(/Retry \d+ videos?\?/);
    await page.getByTestId('processing-retry-all-confirm-cancel').click();
    await expect(dialog).not.toBeVisible();
    await expect(page.getByTestId('processing-notice')).toHaveCount(0);

    // A chip applies at once, no Show button, and is the page's state in the URL
    const failed = page.getByTestId('processing-chip-failed');
    await waitForHydration(failed);
    await failed.click();
    await page.waitForURL(/\/media\/processing\?status=failed$/);
    await expect(failed).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('processing-filter').getByRole('button', { name: 'Show', exact: true })).toHaveCount(0);
  });
});
