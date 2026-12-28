/**
 * Operations › Captions jobs: the list keeps its state tab from page to page and over a new page size,
 * says who started each job by name, and gives the id of the caption version it makes. A video's page
 * lists its caption versions with their ids.
 *
 * Data: one profile, twelve cancelled jobs (no worker picks one up), and one video with five caption
 * versions on the stack, with this run's marker, deleted afterwards, pass or fail.
 * CAPTION_JOBS_REVIEW_SHOTS=<dir> also writes pictures of both pages.
 */
import crypto from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { E2E_ENTITY_PREFIX, LOCAL_STACK } from './support/env';
import { OWNERSHIP_ADMIN_COLS, stackR2, stackSql } from './support/local-stack';
import { horizontalOverflow, pickOption, setPreferences } from './support/ui';

const SEARCH = 'al-ummah-now-search';
const hex = crypto.randomBytes(6).toString('hex');
const owner = `${E2E_ENTITY_PREFIX}cj-owner-${hex}`;
const name = `E2E Captions Owner ${hex}`;
const ids = Array.from({ length: 12 }, (_, i) => `${E2E_ENTITY_PREFIX}cj-${hex}-${String(i).padStart(2, '0')}`);
const versionId = `cv_01KCJ0${hex.toUpperCase().padStart(20, '0')}`;
const videoId = `${E2E_ENTITY_PREFIX}cj-video-${hex}`;
const cv = (n: number) => `cv_01KCJ${n}${hex.toUpperCase().padStart(20, '0')}`;
/** id, language, number, kind, state, error, source, published */
const versions = [
  [cv(1), 'ar', 1, 'transcribe', 'ready', null, null, 0],
  [cv(2), 'ar', 2, 'transcribe', 'ready', null, null, 1],
  [cv(3), 'en', 1, 'translate', 'ready', null, 2, 1],
  [cv(4), 'ar', 3, 'transcribe', 'failed', 'no_speech', null, 0],
  [cv(5), 'ar', 4, 'upload', 'ready', null, null, 0],
] as const;
const SHOTS = process.env.CAPTION_JOBS_REVIEW_SHOTS;

async function pictures(page: Page, name: string, focus: Locator): Promise<void> {
  if (!SHOTS) return;
  const size = page.viewportSize()!;
  for (const theme of ['dark', 'light'] as const) {
    await setPreferences(page, { theme });
    await page.reload();
    await expect(focus).toBeVisible();
    for (const [label, viewport] of [['desktop', { width: 1280, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
      await page.setViewportSize(viewport);
      await focus.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await page.screenshot({ path: `${SHOTS}/${name}-${theme}-${label}.png`, animations: 'disabled' });
    }
  }
  await page.setViewportSize(size);
}
const list = (values: string[]) => values.map((v) => `'${v}'`).join(', ');

test.describe('captions jobs list', () => {
  // One worker: beforeAll runs once per worker, and two sets of twelve would share the pages
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    test.skip(!LOCAL_STACK, 'Seeds the search database through the local stack');
    const ms = Date.now();
    await stackSql(
      SEARCH,
      `INSERT OR REPLACE INTO content_ownership (kind, id, owner_id, admin_title, is_public, admin_cols, created_at, updated_at, indexed_at)
       VALUES ('profile', '${owner}', '${owner}', '${name}', 1, ${OWNERSHIP_ADMIN_COLS}, ${ms}, ${ms}, ${ms})`,
    );
    const rows = ids.map((id, i) => {
      // A day ahead: newest first, so the twelve stay together on top whatever other specs add meanwhile
      const at = new Date(ms + 86_400_000 - i * 1000).toISOString();
      return `('${id}', '${id}', '${id}-video', '${owner}', '${owner}', 'transcribe', 'ar', 'e2e', 'e2e', 'cancelled', '${at}', '${at}', '${at}', 'person', ${i % 2}, ${i === 0 ? `'${versionId}'` : 'NULL'})`;
    });
    await stackSql(
      SEARCH,
      `INSERT INTO caption_jobs (id, idempotency_key, video_id, subject_id, requested_by, kind, language, provider, model, status, created_at, updated_at, finished_at, origin, bulk_run, version_id) VALUES ${rows.join(', ')}`,
    );
  });

  test.afterAll(async () => {
    if (!LOCAL_STACK) return;
    await stackR2('DELETE', 'videos', videoId);
    for (const table of ['caption_versions', 'caption_version_counters']) await stackSql(SEARCH, `DELETE FROM ${table} WHERE video_id = '${videoId}'`);
    await stackSql(SEARCH, `DELETE FROM caption_jobs WHERE id IN (${list(ids)})`);
    await stackSql(SEARCH, `DELETE FROM content_ownership WHERE id = '${owner}'`);
  });

  for (const locale of ['en', 'ar'] as const) {
    test(`CJ-01 ${locale}: the tab is kept across pages and sizes, and each job names who started it`, async ({ page }) => {
      await setPreferences(page, { locale });
      await page.goto('/operations/caption-jobs?filter=cancelled&pageSize=10');
      const rows = page.getByTestId('caption-job-row');
      const mine = (id: string) => page.locator(`[data-testid="caption-job-row"][data-job-id="${id}"]`);
      const onCancelled = async () => {
        expect(new URL(page.url()).searchParams.get('filter')).toBe('cancelled');
        for (const status of await rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-job-status')))) expect(status).toBe('cancelled');
      };
      await expect(rows).toHaveCount(10);
      await onCancelled();

      await expect(mine(ids[0]).getByTestId('caption-job-version-id')).toHaveAttribute('data-full', versionId);
      await expect(mine(ids[1]).getByTestId('caption-job-version-id')).toHaveCount(0);

      const started = mine(ids[0]).getByTestId('caption-job-started-by');
      await expect(started.getByRole('link')).toHaveText(name);
      await expect(started.getByRole('link')).toHaveAttribute('href', `/users/${owner}`);
      await expect(started.locator('.aun-copy')).toHaveCount(1);
      // In the sentence, Copy takes no room (no gap before "in a bulk run") and showing it on hover or focus
      // moves no word; a touch screen always shows it, in the flow
      const copy = started.locator('.aun-copy');
      const shown = () => copy.evaluate((el) => getComputedStyle(el).opacity);
      const sentence = () => started.evaluate((el) => { const r = el.getBoundingClientRect(); return `${r.width}x${r.height} ${el.textContent}`; });
      if (await page.evaluate(() => matchMedia('(hover: none)').matches)) {
        expect(await shown()).toBe('1');
      } else {
        expect(await copy.evaluate((el) => getComputedStyle(el).position)).toBe('absolute');
        expect(await shown()).toBe('0');
        await started.scrollIntoViewIfNeeded();
        const before = await sentence();
        // On the name's first line: a name over two lines has a box wider than its text
        const line = await started.getByRole('link').evaluate((el) => { const r = el.getClientRects()[0]!; return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
        await page.mouse.move(line.x, line.y);
        await expect.poll(shown).toBe('1');
        expect(await sentence()).toBe(before);
        await page.mouse.move(0, 0);
        await expect.poll(shown).toBe('0');
        await copy.focus();
        await expect.poll(shown).toBe('1');
        expect(await sentence()).toBe(before);
        await copy.blur();
      }
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
      await pictures(page, `admin-caption-jobs-${locale}`, mine(ids[0]));

      await page.getByTestId('caption-jobs-pager-next').click();
      await expect(page).toHaveURL(/cursor=/);
      await expect(mine(ids[0])).toHaveCount(0);
      await expect(mine(ids[11])).toBeVisible();
      await onCancelled();

      await page.getByTestId('caption-jobs-pager-first').click();
      await expect(page).not.toHaveURL(/cursor=/);
      await expect(mine(ids[0])).toBeVisible();
      await onCancelled();

      await pickOption(page.getByTestId('caption-jobs-pager-size'), '25');
      await expect(page).toHaveURL(/pageSize=25/);
      await expect(mine(ids[11])).toBeVisible();
      await onCancelled();
    });

    test(`CJ-02 ${locale}: a video's page lists its caption versions with their ids`, async ({ page }) => {
      const now = Date.now();
      const at = (i: number) => new Date(now - (versions.length - i) * 60_000).toISOString();
      const video = { id: videoId, title: `Patience and gratitude ${hex}`, userId: owner, channelId: `${owner}-ch`, isPublic: true, uploadStatus: 'ready', dateCreated: at(0), dateModified: at(0), comments: [], likes: [] };
      expect((await stackR2('PUT', 'videos', videoId, video)).ok).toBe(true);
      const values = versions.map(([id, language, number, kind, state, error, source, published], i) =>
        `('${id}', '${videoId}', '${language}', ${number}, '${kind}', '${state}', ${error ? `'${error}'` : 'NULL'}, ${source ? `'${cv(source)}', 'ar', ${source}` : 'NULL, NULL, NULL'}, '${owner}', '${at(i)}', '${at(i)}', 1, 2, ${published}, ${published ? `'${at(i)}', 1` : 'NULL, NULL'})`);
      await stackSql(SEARCH, `INSERT OR REPLACE INTO caption_versions (id, video_id, language, number, kind, state, error, source_version_id, source_language, source_number, created_by, created_at, updated_at, edit_version, cues, published, published_at, published_version) VALUES ${values.join(', ')}`);

      await setPreferences(page, { locale });
      await page.goto(`/videos/${encodeURIComponent(videoId)}`);
      const card = page.getByTestId('video-captions');
      const rows = card.getByTestId('caption-version');
      await expect(rows).toHaveCount(versions.length);
      expect(await rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-version-id'))), 'newest first').toEqual([5, 4, 3, 2, 1].map(cv));
      await expect(card.locator('[data-state="published"]')).toHaveCount(2);
      await expect(rows.first().getByTestId('caption-version-id')).toHaveAttribute('data-full', cv(5));
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
      await pictures(page, `admin-video-captions-${locale}`, card);
    });
  }
});
