/**
 * The review page against the real admin-api: what people say about each finding is saved, shown after a reload,
 * changed and taken back, also on a review that was only recorded; "All wrong" and its Undo; what was missed;
 * "Nothing was missed" on a pass; and the decisions on one item.
 *
 * Data: invented reviews in the stack's reports database, with this run's marker, deleted afterwards.
 */
import crypto from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { E2E_ENTITY_PREFIX, LOCAL_STACK } from './support/env';
import { stackR2, stackSql } from './support/local-stack';
import { pickOption, horizontalOverflow, setPreferences, waitForHydration } from './support/ui';

const REPORTS = 'al-ummah-now-reports';
const mark = `${E2E_ENTITY_PREFIX}ra-${crypto.randomBytes(6).toString('hex')}`;
const recorded = `${mark}-recorded`;
const passed = `${mark}-passed`;
const rejected = `${mark}-rejected`;
const flag = (n: number) => `${mark}-f${n}`;
const all = [recorded, passed, rejected].map((id) => `'${id}'`).join(', ');

const card = (page: Page, n: number) => page.locator(`[data-testid="review-flag"][data-flag="${flag(n)}"]`);
const answer = (page: Page, n: number, value: 'right' | 'wrong') => card(page, n).getByTestId(`review-flag-${value}`);
const on = (page: Page, n: number, value: 'right' | 'wrong', pressed: boolean) => expect(answer(page, n, value)).toHaveAttribute('aria-pressed', String(pressed));

test.describe('answers about what the check found', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    test.skip(!LOCAL_STACK, 'Seeds the reports database through the local stack');
    const at = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    await stackSql(
      REPORTS,
      `INSERT INTO content_reviews (id, subject_type, subject_id, status, mode, route, hold_cause, decision, reason_code, note, findings_count, created_at, checked_at, decided_at, updated_at) VALUES
        ('${recorded}', 'video', '${mark}-video', 'shadow', 'shadow', 'hold', 'risk', NULL, NULL, NULL, 3, '${at(2)}', '${at(2)}', NULL, '${at(2)}'),
        ('${rejected}', 'video', '${mark}-video', 'rejected', 'enforce', 'hold', 'risk', 'reject', 'spam_scam', 'Please change the title', 0, '${at(30)}', '${at(30)}', '${at(29)}', '${at(29)}'),
        ('${passed}', 'video', '${mark}-other', 'approved', 'enforce', 'approve', NULL, NULL, NULL, NULL, 0, '${at(1)}', '${at(1)}', NULL, '${at(1)}')`,
    );
    await stackSql(
      REPORTS,
      `INSERT INTO content_review_findings (id, review_id, source, category, score, at_ms, end_ms, text, model, rationale, created_at) VALUES
        ('${flag(1)}', '${recorded}', 'metadata', 'spam', 0.7, NULL, NULL, 'An invented title', 'e2e', 'Reads like an advert.', '${at(2)}'),
        ('${flag(2)}', '${recorded}', 'transcript', 'harassment', 0.4, 61000, 90000, 'Invented words from the sound', 'e2e', NULL, '${at(2)}'),
        ('${flag(3)}', '${recorded}', 'transcript', 'spam', 0.35, 120000, 150000, 'More invented words', 'e2e', NULL, '${at(2)}')`,
    );
  });

  test.afterAll(async () => {
    if (!LOCAL_STACK) return;
    await stackSql(REPORTS, `DELETE FROM content_review_answers WHERE review_id IN (${all})`);
    await stackSql(REPORTS, `DELETE FROM content_review_findings WHERE review_id IN (${all})`);
    await stackSql(REPORTS, `DELETE FROM content_reviews WHERE id IN (${all})`);
  });

  test('RA-01 an answer is kept, changed and taken back on a review that was only recorded', async ({ page }) => {
    await page.goto(`/moderation/review/${recorded}`);
    await expect(page.getByTestId('review-recorded-only')).toBeVisible();
    await expect(card(page, 1).getByTestId('review-flag-rationale')).toContainText('Reads like an advert.');
    await waitForHydration(answer(page, 1, 'wrong'));
    await answer(page, 1, 'wrong').click();
    await expect(card(page, 1).getByTestId('review-flag-saved')).toHaveText('Saved');
    await page.reload();
    await on(page, 1, 'wrong', true);
    await waitForHydration(answer(page, 1, 'right'));
    await answer(page, 1, 'right').click();
    await on(page, 1, 'right', true);
    await expect(answer(page, 1, 'right')).toBeEnabled();
    await answer(page, 1, 'right').click();
    await on(page, 1, 'right', false);
    await expect(answer(page, 1, 'right')).toBeEnabled();
    await page.reload();
    await on(page, 1, 'right', false);
    await on(page, 1, 'wrong', false);
  });

  test('RA-02 "All wrong" leaves a given answer alone, and Undo takes back only its own', async ({ page }) => {
    await page.goto(`/moderation/review/${recorded}`);
    await waitForHydration(answer(page, 1, 'right'));
    await answer(page, 1, 'right').click();
    await expect(card(page, 1).getByTestId('review-flag-saved')).toHaveText('Saved');
    await page.getByTestId('review-all-wrong').click();
    await on(page, 2, 'wrong', true);
    await on(page, 3, 'wrong', true);
    await on(page, 1, 'right', true);
    await page.getByRole('button', { name: 'Undo' }).click();
    await on(page, 2, 'wrong', false);
    await page.reload();
    await on(page, 1, 'right', true);
    await on(page, 2, 'wrong', false);
    await on(page, 3, 'wrong', false);
  });

  for (const locale of ['en', 'ar'] as const) {
    test(`RA-06 ${locale}: all flags of the selected rows are wrong at once, and Undo takes back only those`, async ({ page }) => {
      await setPreferences(page, { locale });
      await page.goto(`/moderation/review/${recorded}`);
      await on(page, 1, 'right', true);
      await page.goto('/moderation/review?tab=shadow&sort=newest');
      const row = page.locator(`[data-testid="review-row"][data-row-id="${recorded}"]`);
      await waitForHydration(row.getByTestId('bulk-row'));
      await row.getByTestId('bulk-row').check();
      await expect(page.getByTestId('bulk-answers')).toHaveAttribute('data-count', '1');
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
      await page.getByTestId('bulk-wrong').click();
      await expect(row.getByTestId('bulk-row-answers')).toBeVisible();
      await page.getByTestId('undo-toast-undo').click();
      await expect(page.getByTestId('undo-toast')).toHaveAttribute('data-status', 'undone');
      await page.goto(`/moderation/review/${recorded}`);
      await on(page, 1, 'right', true);
      await on(page, 2, 'wrong', false);
    });
  }

  for (const locale of ['en', 'ar'] as const) {
    test(`RA-03 ${locale}: something missed is added with a note and taken back`, async ({ page }) => {
      await setPreferences(page, { locale });
      await page.goto(`/moderation/review/${recorded}`);
      await waitForHydration(page.getByTestId('review-missed-open'));
      await page.getByTestId('review-missed-open').click();
      await expect(page.getByTestId('review-missed-child-safety')).toBeVisible();
      await pickOption(page.getByTestId('review-missed-category'), 'spam');
      await page.getByTestId('review-missed-note').fill(`${mark} ${locale}`);
      await page.getByTestId('review-missed-save').click();
      const item = page.getByTestId('review-missed-item').filter({ hasText: `${mark} ${locale}` });
      await expect(item).toBeVisible();
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
      await item.getByTestId('review-missed-remove').click();
      await expect(item).toHaveCount(0);
    });
  }

  test('RA-04 "Nothing was missed" on a pass is kept and taken back', async ({ page }) => {
    await page.goto(`/moderation/review/${passed}`);
    await waitForHydration(page.getByTestId('review-clean'));
    await page.getByTestId('review-clean').click();
    await expect(page.getByTestId('review-clean-said')).toBeVisible();
    await page.getByTestId('review-clean-undo').click();
    await expect(page.getByTestId('review-clean')).toBeVisible();
  });

  test('RA-05 the decisions on the item, and the decided review they lead to', async ({ page }) => {
    await page.goto(`/moderation/review/${recorded}`);
    const row = page.locator(`[data-testid="review-decision-row"][data-review="${rejected}"]`);
    await expect(row.getByTestId('review-decided-note')).toContainText('Please change the title');
    await row.getByTestId('review-decision-open').click();
    await expect(page.getByTestId('review-decided')).toHaveAttribute('data-outcome', 'reject');
    await expect(page.getByTestId('review-approve')).toHaveCount(0);
  });

  test('RA-07 the review says how many pictures were checked and why some were skipped', async ({ page }) => {
    await stackSql(REPORTS, `UPDATE content_reviews SET frames_checked = 18, frames_skipped = 4 WHERE id = '${recorded}'`);
    await page.goto(`/moderation/review/${recorded}`);
    await expect(page.getByTestId('review-frames')).toContainText('18 pictures checked, 4 skipped. A skipped picture is blank');
    // The words of a passed text alone: no line
    await page.goto(`/moderation/review/${passed}`);
    await expect(page.getByTestId('review-clean')).toBeVisible();
    await expect(page.getByTestId('review-frames')).toHaveCount(0);
  });

  test('RA-08 how long the words of answered flags are kept is saved, also as "as long as it is on the site"', async ({ page, isMobile }) => {
    test.skip(isMobile, 'One setting for the whole stack: changed by one project only');
    // The stack starts without this file: what a save leaves is put back as it was, with its records
    const file = ['global-settings', 'video-review/settings.json'] as const;
    const stored = await stackR2('GET', ...file);
    const settings: unknown = stored.ok ? await stored.json() : null;
    const started = new Date().toISOString();
    const days = page.getByTestId('review-example-days');
    const keep = page.getByTestId('review-examples-keep');
    const save = async () => {
      await page.getByTestId('review-settings-save').click();
      await expect(page.getByTestId('review-settings').getByRole('status')).toHaveText('Saved.');
      await page.reload();
      await waitForHydration(keep);
    };
    await page.goto('/moderation/review/settings');
    await waitForHydration(keep);
    // Nobody has chosen on a fresh stack: as long as the item is on the site
    await expect(keep).toBeChecked();
    await expect(days).toBeDisabled();
    try {
      await keep.uncheck();
      await days.fill('45');
      await save();
      await expect(days).toHaveValue('45');
      await keep.check();
      await save();
      await expect(keep).toBeChecked();
      await expect(days).toBeDisabled();
    } finally {
      await keep.check();
      await save();
      const put = settings === null ? await stackR2('DELETE', ...file) : await stackR2('PUT', ...file, settings);
      expect(put.ok, `the settings file is put back (${put.status})`).toBe(true);
      await stackSql(REPORTS, `DELETE FROM moderation_actions WHERE subject_type = 'video_review' AND subject_id = 'settings' AND action = 'config_change' AND created_at >= '${started}'`);
    }
  });

  test('RA-09 the settings say how often the check is right, and ask before it holds videos too early', async ({ page }) => {
    await page.goto('/moderation/review/settings');
    await waitForHydration(page.getByTestId('review-settings-save'));
    await expect(page.getByTestId('review-ready')).toHaveAttribute('data-ready', 'false');
    await expect(page.getByTestId('review-need')).toHaveCount(8);
    await expect(page.getByTestId('review-accuracy')).toBeVisible();
    await page.getByTestId('review-mode-enforce').check();
    await page.getByTestId('review-settings-save').click();
    await expect(page.getByTestId('review-not-ready-bullets').locator('li').first()).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
    await page.getByTestId('review-not-ready-cancel').click();
    await page.reload();
    await expect(page.getByTestId('review-mode-enforce')).not.toBeChecked();
  });
});
