/**
 * The admin regrouped by subject (owner, 2026-12-01: "why processing is not made into 2 tab or even better why its
 * video list not with delivery … i think you have serious issues with pages and analytics"). The media pages are
 * one Media pipeline area, the analytics one Analytics area, and Bot protection, Jobs, Indices and database capacity
 * are tabs of Operations (src/lib/legacy-routes.ts).
 * - every old link answers 307 to its new place in one hop, with its query kept, and the new place opens;
 * - the sidebar has one entry per subject, shown to a role that may open any of its tabs and linking to its first
 *   such tab (a moderator's Media pipeline is its Overview); never two entries called "Videos";
 * - Processing is one list: a video's upload state and its R2 transcode side by side, and the select's R2 transcode
 *   filters list the transcodes themselves;
 * - Jobs › Failed has "Retry all failed" (asked, never confirmed here) and its filters keep across the status tabs.
 * Read-only: it opens pages and changes nothing.
 */
import type { APIRequestContext } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { storageStatePath } from './support/env';
import { openMainNav, setPreferences, waitForHydration } from './support/ui';

/** Old URL → where it must land, query included */
const MOVED: [from: string, to: string][] = [
  ['/processing?status=failed', '/media/processing?status=failed'],
  ['/delivery', '/media/delivery'],
  ['/delivery?days=7', '/media/delivery?days=7'],
  ['/delivery?video=abcdefgh', '/media/troubleshooting?video=abcdefgh'],
  ['/delivery?status=failed', '/media/processing?job=failed'],
  ['/delivery/jobs', '/media/processing?job=all'],
  ['/delivery/jobs?status=queued', '/media/processing?job=queued'],
  ['/delivery/live', '/media'],
  ['/delivery/troubleshooting?video=abcdefgh', '/media/troubleshooting?video=abcdefgh'],
  ['/delivery/hdr', '/media/hdr'],
  ['/media-providers', '/media/providers'],
  ['/backfill?run=r1', '/media/backfill?run=r1'],
  ['/stale-uploads', '/media/stale-uploads'],
  ['/video-formats?offset=50', '/media/formats?offset=50'],
  ['/site-visits?days=90', '/analytics?days=90'],
  ['/web-vitals', '/analytics/web-vitals'],
  ['/abuse', '/operations/abuse'],
  ['/jobs?status=failed', '/operations/jobs?status=failed'],
  ['/jobs/some-job', '/operations/jobs'],
  ['/indices', '/operations/indices'],
  ['/costs/databases', '/operations/d1'],
  // Costs › "Alerts and connections" split into Alerts and Connections (2026-12-09); the hash is the browser's
  ['/costs/settings', '/costs/alerts'],
  ['/costs/settings?focus=thresholds', '/costs/alerts?focus=thresholds'],
  ['/costs/settings?focus=connections', '/costs/connections?focus=connections'],
  ['/costs/settings?focus=connection-cloudflare_old', '/costs/connections?focus=connection-cloudflare_old'],
  ['/costs/settings?focus=rates', '/costs/connections?focus=rates'],
];

async function hop(request: APIRequestContext, from: string) {
  const res = await request.get(from, { maxRedirects: 0 });
  const location = res.headers()['location'] ?? '';
  return { status: res.status(), to: location ? new URL(location, 'http://x').pathname + new URL(location, 'http://x').search : '' };
}

test.describe('admin areas', () => {
  test.use({ storageState: storageStatePath('superadmin'), contextOptions: { reducedMotion: 'reduce' } });

  test('IA-01 every old link moves in one hop with its query kept', async ({ page }) => {
    for (const [from, to] of MOVED) {
      const first = await hop(page.request, from);
      expect(first, from).toEqual({ status: 307, to });
      // One hop: the new place is not moved again
      const second = await page.request.get(to, { maxRedirects: 0 });
      expect(second.status(), `${to} answers itself`).toBe(200);
    }
  });

  test('IA-02 an old link opens the tab it meant, in the browser', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await page.goto('/delivery/jobs?status=failed');
    await page.waitForURL(/\/media\/processing\?job=failed$/);
    await expect(page.getByTestId('media-tab-processing')).toHaveAttribute('aria-current', 'page');
    // Transcode history, its Failed chip on
    await expect(page.getByTestId('processing-chip-history')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('processing-history-failed')).toHaveAttribute('aria-current', 'page');
    await page.goto('/costs/databases');
    await page.waitForURL(/\/operations\/d1$/);
    await expect(page.getByTestId('ops-tab-d1')).toHaveAttribute('aria-current', 'page');
    await page.goto('/costs#databases');
    await page.waitForURL(/\/operations\/d1$/);
  });

  test('IA-03 Processing lists each video with its R2 transcode; the transcode filters list transcodes', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await page.goto('/media/processing?status=all');
    const list = page.getByTestId('media-processing');
    await expect(list).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('processing-error')).toHaveCount(0);
    const table = page.getByTestId('processing-table');
    if (await table.count()) {
      // One status in words and one next step per video; Bunny, the R2 job and the check loop sit in Details
      await expect(table.getByRole('columnheader', { name: 'Status' })).toBeVisible();
      await expect(table.getByRole('columnheader', { name: 'Next step' })).toBeVisible();
    }
    // The chips apply at once (no Show button) and the history chip lists the transcodes
    await expect(page.getByTestId('processing-filter').getByRole('button', { name: 'Show', exact: true })).toHaveCount(0);
    const history = page.getByTestId('processing-chip-history');
    await waitForHydration(history);
    await history.click();
    await page.waitForURL(/\/media\/processing\?job=all$/);
    await expect(page.getByTestId('delivery-jobs').or(page.getByTestId('delivery-jobs-empty'))).toBeVisible({ timeout: 30_000 });
  });

  test('IA-04 the sidebar has one entry per subject and never two called "Videos"', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await page.goto('/dashboard');
    const nav = await openMainNav(page);
    for (const [name, href] of [['Analytics', '/analytics'], ['Media pipeline', '/media'], ['Operations', '/operations']] as const) {
      await expect(nav.getByRole('link', { name, exact: true })).toHaveAttribute('href', href);
    }
    for (const gone of ['/processing', '/delivery', '/media-providers', '/backfill', '/stale-uploads', '/video-formats', '/site-visits', '/web-vitals', '/abuse', '/jobs', '/indices']) {
      await expect(nav.locator(`a[href="${gone}"]`), `${gone} is a tab now`).toHaveCount(0);
    }
    await expect(nav.getByRole('link', { name: 'Videos', exact: true })).toHaveCount(1);
  });

  test('IA-06 Jobs › Failed: filters keep across the tabs; Retry all failed asks with the count and Not now changes nothing', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await setPreferences(page, { locale: 'en', theme: 'dark' });
    await page.goto('/operations/jobs?status=failed&kind=video.purge');
    await expect(page.getByTestId('ops-tab-jobs')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('jobs-kind-filter').locator('input[type="hidden"][name="kind"]')).toHaveValue('video.purge');
    // The status tabs keep the kind
    await expect(page.getByTestId('jobs-filters').locator('a[href*="status=all"]').first()).toHaveAttribute('href', /kind=video\.purge/);
    await page.goto('/operations/jobs?status=failed');
    await expect(page.getByTestId('jobs-error')).toHaveCount(0);
    const rows = page.getByTestId('job-row');
    const button = page.getByTestId('jobs-retry-all-button');
    if ((await rows.count()) === 0) {
      // Nothing failed: nothing to retry
      await expect(button).toHaveCount(0);
      return;
    }
    await expect(button).toHaveText('Retry all failed');
    await button.click();
    const dialog = page.getByTestId('jobs-retry-all-dialog');
    const message = page.getByTestId('jobs-retry-all-message');
    await expect(dialog.or(message)).toBeVisible({ timeout: 30_000 });
    if (await dialog.isVisible()) {
      await expect(page.getByTestId('jobs-retry-all-confirm')).toHaveText(/^Retry \d+ jobs?$/);
      await page.getByTestId('jobs-retry-all-cancel').click();
      await expect(dialog).toBeHidden();
    }
    await expect(page.getByTestId('jobs-retry-all-progress')).toHaveCount(0);
    // The other views have no Retry all
    await page.goto('/operations/jobs?status=all');
    await expect(page.getByTestId('jobs-retry-all-button')).toHaveCount(0);
  });

  test.describe('as a moderator', () => {
    test.use({ storageState: storageStatePath('moderator') });

    test('IA-05 Media pipeline is shown and opens its Overview; tabs a moderator may not open send them there', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await setPreferences(page, { locale: 'en', theme: 'dark' });
      await page.goto('/dashboard');
      const nav = await openMainNav(page);
      await expect(nav.getByRole('link', { name: 'Media pipeline', exact: true })).toHaveAttribute('href', '/media');
      await expect(nav.getByRole('link', { name: 'Operations', exact: true })).toHaveAttribute('href', '/operations/jobs');
      await page.goto('/media/delivery');
      await page.waitForURL(/\/media$/);
      await expect(page.getByTestId('media-read-only')).toBeVisible();
    });
  });
});
