/**
 * Media › Playback failures: the list of videos a player gave up on comes a page at a time in the
 * shared pager, keeps its tab (real viewers) from page to page and over a new page size, and shows
 * each video's id in the shared cell, with Copy on the id only.
 *
 * Data: twelve videos with real-viewer failures in the stack's search database (the daily counts the
 * list reads), with this run's marker, deleted afterwards, pass or fail.
 */
import crypto from 'node:crypto';
import { test, expect } from './support/fixtures';
import { E2E_ENTITY_PREFIX, LOCAL_STACK } from './support/env';
import { stackSql } from './support/local-stack';
import { horizontalOverflow, pickOption, setPreferences } from './support/ui';

const SEARCH = 'al-ummah-now-search';
const hex = crypto.randomBytes(6).toString('hex');
const ids = Array.from({ length: 12 }, (_, i) => `${E2E_ENTITY_PREFIX}pf-${hex}-${String(i).padStart(2, '0')}`);
const list = (values: string[]) => values.map((v) => `'${v}'`).join(', ');

test.describe('playback failures list', () => {
  // One worker: beforeAll runs once per worker, and two sets of twelve would share the pages
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    test.skip(!LOCAL_STACK, 'Seeds the search database through the local stack');
    const ms = Date.now();
    const day = new Date(ms).toISOString().slice(0, 10);
    // A day ahead: the latest failure first, so the twelve stay together on top whatever else is there
    const rows = ids.map((id, i) => `('${id}', '${day}', 'viewer', 403, ${2 + i}, ${ms + 86_400_000 - i * 1000})`);
    await stackSql(SEARCH, `INSERT OR REPLACE INTO playback_failure_daily (video_id, day, client, status, n, last_at) VALUES ${rows.join(', ')}`);
  });

  test.afterAll(async () => {
    if (!LOCAL_STACK) return;
    await stackSql(SEARCH, `DELETE FROM playback_failure_daily WHERE video_id IN (${list(ids)})`);
  });

  for (const locale of ['en', 'ar'] as const) {
    test(`PF-01 ${locale}: the tab is kept across pages and sizes; Copy only on the video id`, async ({ page }) => {
      await setPreferences(page, { locale });
      await page.goto('/media/playback-failures?who=viewer&pageSize=10');
      const rows = page.getByTestId('playback-video');
      const mine = (id: string) => rows.filter({ has: page.locator(`[data-full="${id}"]`) });
      const onViewer = async () => {
        expect(new URL(page.url()).searchParams.get('who')).toBe('viewer');
        await expect(page.locator('[data-testid="playback-quiet"]')).toHaveCount(0);
      };
      await expect(rows).toHaveCount(10);
      await expect(mine(ids[0])).toBeVisible();
      await onViewer();
      // The id is the only value with Copy; counts, dates and the title have none
      await expect(mine(ids[0]).locator('.aun-copy')).toHaveCount(1);
      await expect(mine(ids[0]).getByTestId('playback-video-id').locator('.aun-copy')).toHaveCount(1);
      await expect(page.getByTestId('playback-videos-pager-range')).toBeVisible();
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);

      await page.getByTestId('playback-videos-pager-next').click();
      await expect(page).toHaveURL(/page=2/);
      await expect(mine(ids[0])).toHaveCount(0);
      await expect(mine(ids[11])).toBeVisible();
      await onViewer();

      await page.getByTestId('playback-videos-pager-prev').click();
      await expect(page).not.toHaveURL(/page=2/);
      await expect(mine(ids[0])).toBeVisible();
      await onViewer();

      await pickOption(page.getByTestId('playback-videos-pager-size'), '25');
      await expect(page).toHaveURL(/pageSize=25/);
      await expect(mine(ids[0])).toBeVisible();
      await expect(mine(ids[11])).toBeVisible();
      await onViewer();

      // A tab keeps the size and starts on its first page
      await page.locator('[data-testid="playback-who"] a').first().click();
      await expect(page).not.toHaveURL(/who=/);
      await expect(page).toHaveURL(/pageSize=25/);
      await expect(rows.first()).toBeVisible();
    });
  }
});
