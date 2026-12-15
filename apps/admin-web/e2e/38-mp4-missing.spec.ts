/**
 * Media › Progressive MP4s: "Make missing MP4s (most viewed first)" (api-videos lib/media/mp4-missing.ts,
 * docs/media-delivery/RUNBOOK.md).
 *
 * - MP4-01 an admin without the super admin role has no tab, and the page sends them to the Media overview.
 * - MP4-02 the super admin presses it (in-app confirm): the run pages public videos by views on the stack's
 *   queue and queues one remux job per video without its MP4. When one job's end comes back failed and one
 *   ready, the tab shows Done, Failed and Waiting, and the failure links to its Errors page item. Pressed
 *   again, the new run queues neither video a second time (both counted as queued earlier).
 * - With MP4_MISSING_REVIEW_SHOTS set: dark screenshots, en and ar, desktop and phone.
 *
 * Data: three throwaway public videos with a ready R2 rendition and no MP4 (records in the stack's videos
 * bucket, ready media_jobs rows and visible search rows with a very high view count, so they come first),
 * deleted afterwards with their claims and the runs' records. The stack runs no transcoder, so the queued
 * jobs never run: their ends are posted to api-videos' internal MP4 event route as apps/media does. The run
 * is the site's latest, so the spec is shared-state. Local stack only.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { ADMIN_WEB_URL, LOCAL_STACK, VIDEOS_API_URL, storageStatePath } from './support/env';
import { stackR2, stackR2Keys, stackSql } from './support/local-stack';
import { setPreferences } from './support/ui';

const SEARCH_DB = 'al-ummah-now-search';
const SETTINGS = 'global-settings';
/** The stack's INTERNAL_API_KEY (scripts/local-stack/stack.ts LOCAL_SECRETS) */
const INTERNAL_KEY = 'local-stack-internal-key';
const local = LOCAL_STACK && /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(ADMIN_WEB_URL);
const q = (v: string | number) => (typeof v === 'number' ? String(v) : `'${v.replace(/'/g, "''")}'`);
const REV = 'e2emp4rev0000001';

function record(id: string, title: string) {
  const rung = (name: string, width: number, height: number) => ({ name, width, height, maxrate: 1, bandwidth: 1, bytes: 1, segments: 1 });
  return {
    id, title, userId: 'e2e-mp4-owner', channelId: 'e2e-mp4-channel', isPublic: true, uploadStatus: 'ready', status: 'ready', duration: 60,
    createdAt: new Date().toISOString(), bunnyRemoved: true,
    r2: {
      status: 'ready', jobId: `job-${id}`, rev: REV, access: 'pub', attempts: 1, queuedAt: new Date().toISOString(),
      result: { rungs: [rung('360p', 640, 360), rung('480p', 854, 480)], objects: 1, bytes: 1, durationSeconds: 60, source: {}, timings: {}, thumbnail: 'thumb.jpg' },
    },
  };
}

async function mp4Event(videoId: string, jobId: string, type: 'ready' | 'failed') {
  const event = { videoId, jobId, rev: REV, access: 'pub', type, at: new Date().toISOString(), ...(type === 'ready' ? { mp4: { file: 'video.mp4', rung: '480p', width: 854, height: 480, bytes: 5 } } : { error: 'ffmpeg exited 1 (e2e)' }) };
  const res = await fetch(`${VIDEOS_API_URL}/internal/media/mp4`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-API-Key': INTERNAL_KEY }, body: JSON.stringify(event) });
  if (!res.ok) throw new Error(`MP4 event ${type} for ${videoId} -> ${res.status} ${await res.text()}`);
}

async function claimOf(videoId: string): Promise<{ jobId: string; runId?: string } | null> {
  const res = await stackR2('GET', SETTINGS, `ops/mp4-remux/${videoId}.json`);
  if (!res.ok) return null;
  const body = (await res.json().catch(() => null)) as { value?: unknown } | { jobId: string } | null;
  const value = body && 'value' in body ? body.value : body;
  return (typeof value === 'string' ? JSON.parse(value) : value) as { jobId: string; runId?: string } | null;
}

const figure = (page: Page, key: string) => page.getByTestId(`mp4-missing-${key}`);

test.describe('Make missing MP4s', () => {
  test.skip(!local, 'Seeds its own public videos on the loopback stack');

  test.describe('as an admin without the super admin role', () => {
    test.use({ storageState: storageStatePath('admin') });

    test('MP4-01 has no tab, and the page sends them to the Media overview', async ({ page }) => {
      await page.goto('/media/hdr');
      await expect(page.getByTestId('media-tabs')).toBeVisible();
      await expect(page.getByTestId('media-tab-mp4')).toHaveCount(0);
      await page.goto('/media/mp4');
      await expect(page).not.toHaveURL(/\/media\/mp4/);
      await expect(page.getByTestId('mp4-missing')).toHaveCount(0);
    });
  });

  test.describe('as the super admin', () => {
    test.use({ storageState: storageStatePath('superadmin'), contextOptions: { reducedMotion: 'reduce' }, timezoneId: 'America/New_York' });

    test('MP4-02 queues each video once, shows done, failed and waiting, and links the failure to Errors', async ({ page }) => {
      test.setTimeout(240_000);
      const key = crypto.randomUUID().slice(0, 8);
      const ids = ['a', 'b', 'c'].map((n) => `e2e-mp4-${n}-${key}`);
      const titles = ['Patience in hard times', 'The night of Qadr', 'Friday khutbah: gratitude'];
      try {
        for (const [i, id] of ids.entries()) {
          const put = await stackR2('PUT', 'videos', id, record(id, titles[i]!));
          expect(put.ok, `seed record ${id}`).toBe(true);
        }
        const now = Date.now();
        await stackSql(SEARCH_DB, ids.map((id, i) => `INSERT INTO media_jobs (video_id, job_id, status, access, attempts, queued_at, updated_at) VALUES (${q(id)}, ${q(`job-${id}`)}, 'ready', 'pub', 1, ${q(new Date(now).toISOString())}, ${q(new Date(now).toISOString())});
          INSERT INTO search_videos (id, channel_id, visible, views, payload, created_at) VALUES (${q(id)}, 'e2e-mp4-channel', 1, ${900_000_000_000 - i}, ${q(JSON.stringify({ id, title: titles[i] }))}, ${now})`).join(';\n'));

        await page.goto('/media/mp4');
        await expect(page.getByTestId('media-tab-mp4')).toHaveCount(1);
        const start = page.getByTestId('mp4-missing-start');
        await expect(start).toBeEnabled();
        await start.click();
        const confirm = page.getByTestId('mp4-missing-confirm-dialog');
        await expect(confirm).toBeVisible();
        await confirm.getByRole('button', { name: 'Start', exact: true }).click();

        // The run pages through the stack's processing-check queue and claims each video for one job
        const claims = new Map<string, { jobId: string; runId?: string }>();
        await expect.poll(async () => {
          for (const id of ids) {
            const claim = await claimOf(id);
            if (claim) claims.set(id, claim);
          }
          return claims.size;
        }, { timeout: 90_000, message: 'each seeded video claimed for one remux job' }).toBe(3);
        const runId = claims.get(ids[0]!)!.runId;
        expect(runId).toMatch(/^mp4m-/);
        for (const claim of claims.values()) expect(claim.runId).toBe(runId);

        // apps/media's answers: one MP4 made, one remux that gave up; the third is still out
        await mp4Event(ids[0]!, claims.get(ids[0]!)!.jobId, 'ready');
        await mp4Event(ids[1]!, claims.get(ids[1]!)!.jobId, 'failed');
        await expect.poll(async () => {
          await page.reload();
          return [await figure(page, 'done').textContent(), await figure(page, 'failed').textContent()];
        }, { timeout: 60_000 }).toEqual(['1', '1']);
        await expect(Number(await figure(page, 'queued').textContent())).toBeGreaterThanOrEqual(3);
        await expect(Number(await figure(page, 'pending').textContent())).toBeGreaterThanOrEqual(1);
        const failed = page.locator(`[data-video-id="${ids[1]}"]`);
        await expect(failed).toContainText(titles[1]!);
        // The Errors page item lands through admin-api's ingest queue: then the row opens it
        await expect.poll(async () => {
          await page.reload();
          return failed.getByTestId('mp4-missing-open-error').count();
        }, { timeout: 60_000, message: 'the failure links to its Errors item' }).toBe(1);
        await expect(failed.getByTestId('mp4-missing-open-error')).toHaveAttribute('href', /^\/errors\/eg_/);

        const directory = process.env.MP4_MISSING_REVIEW_SHOTS;
        if (directory) {
          await mkdir(directory, { recursive: true });
          const whole = async (name: string, size: { width: number; height: number }) => {
            const height = await page.evaluate(() => document.documentElement.scrollHeight);
            await page.setViewportSize({ width: size.width, height: Math.max(size.height, height) });
            await page.screenshot({ path: join(directory, name), animations: 'disabled' });
            await page.setViewportSize(size);
          };
          for (const locale of ['en', 'ar'] as const) {
            for (const device of ['desktop', 'phone'] as const) {
              const size = device === 'phone' ? { width: 390, height: 844 } : { width: 1440, height: 960 };
              await page.setViewportSize(size);
              await setPreferences(page, { locale, theme: 'dark' });
              await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
              await page.goto('/media/mp4');
              await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
              await expect(page.locator(`[data-video-id="${ids[1]}"]`)).toBeVisible();
              await whole(`mp4-missing-${locale}-${device}-dark.png`, size);
            }
          }
          await setPreferences(page, { locale: 'en', theme: 'dark' });
          await page.setViewportSize({ width: 1280, height: 900 });
        }

        // Pressed again once that run is done: a new run, and neither video is queued a second time
        await page.goto('/media/mp4');
        await expect(page.getByTestId('mp4-missing-start')).toBeEnabled({ timeout: 60_000 });
        await page.getByTestId('mp4-missing-start').click();
        await page.getByTestId('mp4-missing-confirm-dialog').getByRole('button', { name: 'Start', exact: true }).click();
        await expect.poll(async () => {
          await page.reload();
          return page.getByTestId('mp4-missing-start').isEnabled();
        }, { timeout: 90_000, message: 'the second run finishes' }).toBe(true);
        for (const id of ids) expect((await claimOf(id))?.jobId, `${id} keeps its one job`).toBe(claims.get(id)!.jobId);
        await expect(page.getByTestId('mp4-missing-skipped')).toContainText(/Queued earlier: [1-9]/);
      } finally {
        for (const id of ids) {
          await stackR2('DELETE', 'videos', id);
          await stackR2('DELETE', SETTINGS, `ops/mp4-remux/${id}.json`);
        }
        await stackSql(SEARCH_DB, `DELETE FROM media_jobs WHERE video_id IN (${ids.map(q).join(',')}); DELETE FROM search_videos WHERE id IN (${ids.map(q).join(',')})`);
        for (const k of await stackR2Keys(SETTINGS, 'ops/mp4-missing/')) await stackR2('DELETE', SETTINGS, k);
      }
    });
  });
});
