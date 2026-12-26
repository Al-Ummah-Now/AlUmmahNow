/**
 * The results of the automatic checks (owner 2026-12-23): AI moderation says what was written, where, why it was
 * marked and what happened, lists what passed too, sorts by a column over the whole list, and says that it reads
 * titles and descriptions only; Videos in review lists what passed by itself.
 *
 * Data: three checks by one invented author and one automatic pass in the stack's reports database, with this run's
 * marker, deleted afterwards, pass or fail.
 */
import crypto from 'node:crypto';
import { test, expect } from './support/fixtures';
import { E2E_ENTITY_PREFIX, LOCAL_STACK } from './support/env';
import { stackSql } from './support/local-stack';
import { horizontalOverflow, pickOption, setPreferences, waitForHydration } from './support/ui';

const REPORTS = 'al-ummah-now-reports';
const mark = `${E2E_ENTITY_PREFIX}mr-${crypto.randomBytes(6).toString('hex')}`;
const author = `${mark}-author`;
const sure = `${mark}-sure`;
const unsure = `${mark}-unsure`;
const title = `${mark}-title`;
const review = `${mark}-review`;

test.describe('results of the automatic checks', () => {
  // One worker: beforeAll runs once per worker, and one test reviews an item
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    test.skip(!LOCAL_STACK, 'Seeds the reports database through the local stack');
    const now = Date.now();
    const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    const row = (id: string, type: string, surface: string, category: string | null, score: number | null, decision: string, status: string, minutes: number) =>
      `('${id}', '${type}', '${id}-item', ${type === 'comment' ? `'${mark}-video'` : 'NULL'}, '${surface}', '${author}', 'en', '{}', ${category ? `'${category}'` : 'NULL'}, ${score ?? 'NULL'}, '${decision}', ${score ? Math.round(score * 100) : 0}, '${status}', '${at(minutes)}')`;
    await stackSql(
      REPORTS,
      `INSERT INTO moderation_signals (id, subject_type, subject_id, parent_id, surface, author_id, language, categories_json, top_category, top_score, decision, priority, review_status, created_at) VALUES ${[
        row(sure, 'comment', 'video_comment', 'spam', 0.96, 'would_hide', 'pending', 30),
        row(unsure, 'comment', 'video_comment', 'harassment', 0.61, 'would_flag', 'pending', 20),
        row(title, 'video', 'video_metadata', null, null, 'none', 'n/a', 10),
      ].join(', ')}`,
    );
    await stackSql(
      REPORTS,
      `UPDATE moderation_signals SET checked_text = 'A comment with invented words in it', found_json = '${JSON.stringify([{ category: 'spam', score: 0.96, quote: 'invented words', rationale: 'Reads like an advert.' }])}' WHERE id = '${sure}'`,
    );
    await stackSql(
      REPORTS,
      `INSERT INTO content_reviews (id, subject_type, subject_id, status, mode, route, created_at, checked_at, updated_at) VALUES ('${review}', 'video', '${review}-video', 'approved', 'enforce', 'approve', '${at(9)}', '${at(8)}', '${at(8)}')`,
    );
  });

  test.afterAll(async () => {
    if (!LOCAL_STACK) return;
    const ids = `('${sure}', '${unsure}', '${title}')`;
    await stackSql(REPORTS, `DELETE FROM moderation_actions WHERE signal_id IN ${ids}`);
    await stackSql(REPORTS, `DELETE FROM moderation_signals WHERE id IN ${ids}`);
    await stackSql(REPORTS, `DELETE FROM content_reviews WHERE id = '${review}'`);
  });

  for (const locale of ['en', 'ar'] as const) {
    test(`MR-01 ${locale}: what needs you and everything checked; a title is only a title; sorting keeps the search`, async ({ page, isMobile }) => {
      await setPreferences(page, { locale });
      await page.goto(`/moderation/ai?q=${author}`);
      const rows = page.getByTestId('ai-row');
      const ids = () => rows.evaluateAll((list) => list.map((r) => r.getAttribute('data-signal-id')));
      await expect(page.getByTestId('ai-state-line')).toBeVisible();
      await expect(page.getByTestId('ai-scope')).toBeVisible();
      await expect(page.getByTestId('ai-media-link')).toHaveAttribute('href', '/moderation/review');
      await expect(rows).toHaveCount(2);
      const first = rows.filter({ has: page.locator(`[href="/moderation/ai/${sure}"]`) });
      await expect(first.getByTestId('ai-row-reason')).toContainText(locale === 'en' ? 'Looks like spam' : 'يبدو أنه رسالة مزعجة');
      await expect(first.getByTestId('ai-row-sure')).toContainText(locale === 'en' ? '96%' : '٩٦');
      expect(await page.getByTestId('ai-table').innerText()).not.toMatch(/would_|shadow|neuron/i);

      await page.goto(`/moderation/ai?q=${author}&tab=all`);
      await expect(rows).toHaveCount(3);
      expect(await ids(), 'newest first').toEqual([title, unsure, sure]);
      await expect(rows.first().getByTestId('ai-row-where')).toContainText(locale === 'en' ? 'Title and description only' : 'العنوان والوصف فقط');
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);

      if (isMobile) await pickOption(page.getByTestId('sort-select'), 'confidence_asc');
      else {
        // It shares its column with why the item was marked
        const sort = page.getByTestId('ai-sort-sure').locator('a');
        const header = page.locator('th').filter({ has: page.getByTestId('ai-sort-sure') });
        await sort.click();
        await expect(header).toHaveAttribute('aria-sort', 'descending');
        await sort.click();
        await expect(header).toHaveAttribute('aria-sort', 'ascending');
      }
      await expect(page).toHaveURL(/sort=confidence_asc/);
      expect(new URL(page.url()).searchParams.get('q')).toBe(author);
      // The least sure first; what has no score comes last
      await expect.poll(ids).toEqual([unsure, sure, title]);
    });

    test(`MR-02 ${locale}: what passed by itself is listed as automatic`, async ({ page }) => {
      await setPreferences(page, { locale });
      await page.goto('/moderation/review?tab=passed');
      await expect(page.getByTestId('review-state-line')).toBeVisible();
      await expect(page.getByTestId('review-settings-link')).toHaveAttribute('href', '/moderation/review/settings');
      const mine = page.getByTestId('review-row').filter({ has: page.locator(`[href="/moderation/review/${review}"]`) });
      await expect(mine.getByTestId('review-row-automatic')).toBeVisible();
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
    });
  }

  for (const locale of ['en', 'ar'] as const) {
    test(`MR-04 ${locale}: the settings say how often the AI is right; the answer line leads there`, async ({ page }) => {
      await setPreferences(page, { locale });
      await page.goto(`/moderation/ai?q=${author}`);
      await page.getByTestId('ai-answer-hint').getByRole('link').click();
      await expect(page).toHaveURL(/\/moderation\/ai\/settings\?focus=ai-moderation-feedback/);
      const card = page.getByTestId('ai-feedback');
      await expect(card).toBeVisible();
      expect(await card.innerText()).not.toMatch(/would_|shadow|neuron|threshold/i);
      await expect(page.getByTestId('ai-config-save')).toHaveCount(1);
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
    });
  }

  test('MR-06 the lantern street starts without moving the page', async ({ page }) => {
    await setPreferences(page, { locale: 'en' });
    await page.goto(`/moderation/ai?q=${author}`);
    const link = page.getByTestId('ai-answer-hint').getByRole('link');
    await expect(link).toBeVisible();
    const tops = await link.evaluate((el) => {
      const html = document.documentElement;
      const had = html.classList.contains('fanous-street');
      const top = (on: boolean) => {
        html.classList.toggle('fanous-street', on);
        return el.getBoundingClientRect().top;
      };
      const measured = { without: top(false), with: top(true) };
      html.classList.toggle('fanous-street', had);
      return measured;
    });
    expect(tops.with).toBeCloseTo(tops.without, 0);
  });

  test('MR-05 a passed text can be marked as missed and the mark taken back', async ({ page }) => {
    await page.goto(`/moderation/ai?q=${author}&tab=all`);
    const row = page.locator(`[data-testid="ai-row"][data-signal-id="${title}"]`);
    await row.getByTestId('ai-row-missed').click();
    await pickOption(row.getByTestId('ai-missed-category'), 'harassment');
    await row.getByTestId('ai-missed-confirm').click();
    await expect(row.getByTestId('ai-row-handled')).toContainText('Harassment');
    await page.goto(`/moderation/ai/${title}`);
    await page.getByTestId('ai-missed-undo').click();
    await expect(page.getByTestId('ai-missed-undo')).toHaveCount(0);
    await expect(page.getByTestId('ai-missed-open')).toBeVisible();
  });

  test('MR-07 a recorded flag shows its words, and several are answered at once and taken back', async ({ page }) => {
    await page.goto(`/moderation/ai?q=${author}`);
    const row = page.locator(`[data-testid="ai-row"][data-signal-id="${sure}"]`);
    await expect(row.getByTestId('ai-row-quote')).toHaveText('invented words');
    await expect(row.getByTestId('ai-row-said')).toContainText('Reads like an advert.');
    const all = page.getByTestId('bulk-all').or(page.getByTestId('bulk-all-named')).filter({ visible: true });
    await waitForHydration(all);
    await all.check();
    await expect(page.getByTestId('bulk-answers')).toHaveAttribute('data-count', '2');
    await page.getByTestId('bulk-wrong').click();
    await expect(page.getByTestId('ai-row')).toHaveCount(0);
    await page.getByTestId('undo-toast-undo').click();
    await expect(page.getByTestId('ai-row')).toHaveCount(2);
    await page.goto(`/moderation/ai/${sure}`);
    await expect(page.getByTestId('ai-signal-quote')).toHaveText('invented words');
  });

  test('MR-03 agreeing on the row takes the item from Needs you to Reviewed', async ({ page }) => {
    await page.goto(`/moderation/ai?q=${author}`);
    const row = page.locator(`[data-testid="ai-row"][data-signal-id="${unsure}"]`);
    await row.getByTestId('ai-row-agree').click();
    await expect(row).toHaveCount(0);
    // Undo puts it back, and it can be answered again
    await page.getByTestId('undo-toast-undo').click();
    await expect(row).toHaveCount(1);
    await row.getByTestId('ai-row-agree').click();
    await expect(row).toHaveCount(0);
    await page.goto(`/moderation/ai?q=${author}&tab=history`);
    await expect(row.getByTestId('ai-row-handled')).toBeVisible();
    // The item itself: the technical part is there, closed
    await page.goto(`/moderation/ai/${unsure}`);
    await expect(page.getByTestId('ai-signal-reason')).toHaveText('Looks like harassment');
    await expect(page.getByTestId('ai-technical')).not.toHaveAttribute('open', /.*/);
  });

  test('MR-08 a flag on a text that was edited and checked again is closed from the page, and stays listed', async ({ page }) => {
    const who = `${mark}-edited`;
    const row = (id: string, decision: string, status: string, category: string, minutes: number) => {
      const at = new Date(Date.now() - minutes * 60_000).toISOString();
      return `('${id}', 'comment', '${who}-item', '${mark}-video', 'video_comment', '${who}', 'en', '{}', ${category}, ${category === 'NULL' ? 'NULL' : 0.8}, '${decision}', 1, '${status}', '${at}')`;
    };
    await stackSql(
      REPORTS,
      `INSERT INTO moderation_signals (id, subject_type, subject_id, parent_id, surface, author_id, language, categories_json, top_category, top_score, decision, priority, review_status, created_at) VALUES ${[row(`${who}-old`, 'would_flag', 'pending', "'spam'", 40), row(`${who}-new`, 'none', 'n/a', 'NULL', 5)].join(', ')}`,
    );
    try {
      await page.goto(`/moderation/ai?q=${who}`);
      await expect(page.getByTestId('ai-row')).toHaveCount(1);
      const button = page.getByTestId('ai-outdated-button');
      await waitForHydration(button);
      await button.click();
      await page.getByTestId('ai-outdated-confirm').click();
      await expect(page.getByTestId('ai-outdated-status')).toContainText('closed');
      await expect(page.getByTestId('ai-row')).toHaveCount(0);
      await page.goto(`/moderation/ai?q=${who}&tab=all`);
      await expect(page.locator(`[data-testid="ai-row"][data-signal-id="${who}-old"]`)).toHaveCount(1);
    } finally {
      // instr: D1 refuses a LIKE pattern of more than 50 bytes
      await stackSql(REPORTS, `DELETE FROM moderation_actions WHERE action = 'close_outdated' AND instr(details_json, '${who}-old') > 0`);
      await stackSql(REPORTS, `DELETE FROM moderation_signals WHERE author_id = '${who}'`);
    }
  });
});
