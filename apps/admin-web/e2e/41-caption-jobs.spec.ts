/**
 * Operations › Captions jobs: the list keeps its state tab from page to page and over a new page size,
 * says who started each job by name, and gives the id of the caption version it makes.
 *
 * Data: one profile and twelve cancelled jobs (no worker picks one up) in the stack's search database,
 * with this run's marker, deleted afterwards, pass or fail.
 */
import crypto from 'node:crypto';
import { test, expect } from './support/fixtures';
import { E2E_ENTITY_PREFIX, LOCAL_STACK } from './support/env';
import { OWNERSHIP_ADMIN_COLS, stackSql } from './support/local-stack';
import { horizontalOverflow, pickOption, setPreferences } from './support/ui';

const SEARCH = 'al-ummah-now-search';
const hex = crypto.randomBytes(6).toString('hex');
const owner = `${E2E_ENTITY_PREFIX}cj-owner-${hex}`;
const name = `E2E Captions Owner ${hex}`;
const ids = Array.from({ length: 12 }, (_, i) => `${E2E_ENTITY_PREFIX}cj-${hex}-${String(i).padStart(2, '0')}`);
const versionId = `cv_01KCJ0${hex.toUpperCase().padStart(20, '0')}`;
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

      await expect(mine(ids[0]).getByTestId('caption-job-version-id')).toContainText(versionId);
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
  }
});
