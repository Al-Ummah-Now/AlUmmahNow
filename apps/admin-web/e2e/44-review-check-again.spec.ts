/**
 * "Run failed checks again" on Videos in review: counts, asks, and says for each check why it did not start. The
 * automatic check is off on the local stack, so nothing starts and every review must be left as it was.
 *
 * Data: two invented reviews in the stack's reports database, with this run's marker, deleted afterwards.
 */
import crypto from 'node:crypto';
import { test, expect } from './support/fixtures';
import { E2E_ENTITY_PREFIX, LOCAL_STACK } from './support/env';
import { stackSql } from './support/local-stack';
import { horizontalOverflow, setPreferences } from './support/ui';

const REPORTS = 'al-ummah-now-reports';
const mark = `${E2E_ENTITY_PREFIX}ca-${crypto.randomBytes(6).toString('hex')}`;
const stopped = `${mark}-stopped`;
const failed = `${mark}-failed`;

test.describe('running failed checks again', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    test.skip(!LOCAL_STACK, 'Seeds the reports database through the local stack');
    const at = new Date(Date.now() - 5 * 3_600_000).toISOString();
    await stackSql(
      REPORTS,
      `INSERT INTO content_reviews (id, subject_type, subject_id, status, mode, route, hold_cause, created_at, checked_at, updated_at) VALUES ('${stopped}', 'video', '${stopped}-video', 'checking', 'enforce', NULL, NULL, '${at}', NULL, '${at}'), ('${failed}', 'video', '${failed}-video', 'in_review', 'enforce', 'hold', 'check_failed', '${at}', '${at}', '${at}')`,
    );
  });

  test.afterAll(async () => {
    if (LOCAL_STACK) await stackSql(REPORTS, `DELETE FROM content_reviews WHERE id IN ('${stopped}', '${failed}')`);
  });

  for (const locale of ['en', 'ar'] as const) {
    test(`CA-01 ${locale}: asks first, then says why nothing started, and changes nothing`, async ({ page }) => {
      await setPreferences(page, { locale });
      await page.goto('/moderation/review');
      const button = page.getByTestId('review-check-again-button');
      const dialog = page.getByTestId('review-check-again-dialog');
      await expect(async () => {
        await button.click();
        await expect(dialog).toBeVisible({ timeout: 5_000 });
      }).toPass();
      await page.getByTestId('review-check-again-cancel').click();
      await expect(dialog).toBeHidden();

      await button.click();
      await expect(dialog).toBeVisible();
      await page.getByTestId('review-check-again-confirm').click();
      const refused = page.getByTestId('review-check-again-refused');
      for (const id of [stopped, failed]) {
        const item = refused.locator('li').filter({ has: page.locator(`[href="/moderation/review/${id}"]`) });
        await expect(item).toContainText(locale === 'en' ? 'The automatic check is off.' : 'الفحص الآلي متوقف.');
      }
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
      await page.goto(`/moderation/review/${failed}`);
      await expect(page.getByTestId('review-check-again-button')).toBeVisible();
      await expect(page.getByTestId('review-approve')).toBeEnabled();
      await expect(page.getByTestId('review-speed-1.5')).toHaveText(locale === 'en' ? '1.5×' : '١٫٥×');
      const [back, card] = await Promise.all([page.getByTestId('review-back').boundingBox(), page.getByTestId('review-player').boundingBox()]);
      expect(card!.y - (back!.y + back!.height)).toBeGreaterThanOrEqual(16);
    });
  }
});
