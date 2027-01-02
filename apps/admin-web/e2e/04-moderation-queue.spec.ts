import { test, expect } from './support/fixtures';
import { adminApi, listReports, PAGINATION_REASON } from './support/api';
import { pickOption, optionTexts } from './support/ui';

/** The pagination fixture's reports only: other tests file and close pending comment reports meanwhile */
const PAGED = `status=pending&entity_type=comment&reason=${PAGINATION_REASON}`;

test.describe('moderation queue', () => {
  test('MOD-01 lists a newly filed report with its details and a View link', async ({ page, makeReport }) => {
    const report = await makeReport({ label: 'queue', entityType: 'video', reason: 'harassment' });
    await page.goto('/moderation?status=pending&entity_type=video');
    const row = page.locator(`[data-testid="report-row"][data-report-id="${report.id}"]`);
    await expect(row).toBeVisible();
    await expect(row).toContainText('Video');
    await expect(row).toContainText('Harassment');
    await expect(row.getByTestId('status-chip')).toHaveText('Pending');
    await expect(row.locator('time')).toHaveAttribute('datetime', report.created_at);
    await row.getByRole('link', { name: /View/ }).click();
    await expect(page).toHaveURL(new RegExp(`/moderation/reports/${report.id}$`));
    await expect(page.getByTestId('report-id')).toHaveText(report.id);
  });

  test('MOD-02 status filter narrows the list and is reflected in the URL', async ({ page, makeReport }) => {
    // Own a pending report so the filtered list is never empty (teardowns dismiss e2e reports)
    await makeReport({ label: 'status-filter' });
    await page.goto('/moderation');
    await pickOption(page.getByRole('combobox', { name: 'Status', exact: true }), 'pending');
    await expect(page).toHaveURL(/status=pending/);
    await expect(page.getByTestId('report-row').first()).toBeVisible();
    const chips = page.getByTestId('status-chip');
    const count = await chips.count();
    for (let i = 0; i < count; i++) {
      await expect(chips.nth(i)).toHaveAttribute('data-status', 'pending');
    }
    // The select keeps showing the active filter after navigation
    await expect(page.getByRole('combobox', { name: 'Status', exact: true })).toHaveAttribute('data-value', 'pending');
  });

  test('MOD-03 content type filter narrows the list', async ({ page, makeReport }) => {
    await makeReport({ label: 'type', entityType: 'channel' });
    await page.goto('/moderation');
    await pickOption(page.getByRole('combobox', { name: 'Content type', exact: true }), 'channel');
    await expect(page).toHaveURL(/entity_type=channel/);
    const rows = page.getByTestId('report-row');
    await expect(rows.first()).toBeVisible();
    const count = await rows.count();
    for (let i = 0; i < count; i++) {
      await expect(rows.nth(i).locator('td').first()).toContainText('Channel');
    }
  });

  test('MOD-04 combined filters match admin-api totals and can be cleared', async ({ page }) => {
    // Other jobs file and close pending comment reports (21 at a time in their
    // setup) while this runs: bracket the page's total between admin-api reads
    // taken just before and after it, and retry a burst that moved it further.
    const query = 'status=pending&entity_type=comment&limit=1';
    await expect
      .poll(async () => {
        const before = (await listReports(query)).total;
        await page.goto('/moderation?status=pending&entity_type=comment');
        const shown = Number(await page.getByTestId('reports-total').getAttribute('data-total'));
        const after = (await listReports(query)).total;
        const inRange = shown >= Math.min(before, after) - 10 && shown <= Math.max(before, after) + 10;
        // The failure message shows the last reading
        return inRange ? 'in range' : `page ${shown}, admin-api ${before} before and ${after} after`;
      }, { timeout: 60_000, intervals: [2_000, 5_000] })
      .toBe('in range');
    await expect(page.getByRole('combobox', { name: 'Status', exact: true })).toHaveAttribute('data-value', 'pending');
    await expect(page.getByRole('combobox', { name: 'Content type', exact: true })).toHaveAttribute('data-value', 'comment');
    await page.getByRole('link', { name: 'Clear filters' }).click();
    await expect(page).toHaveURL(/\/moderation$/);
    await expect(page.getByRole('combobox', { name: 'Status', exact: true })).toHaveAttribute('data-value', '');
    await expect(page.getByRole('combobox', { name: 'Content type', exact: true })).toHaveAttribute('data-value', '');
  });

  test('MOD-05 filters work from the keyboard via the Apply button', async ({ page, browserName, isMobile }) => {
    test.skip(isMobile, 'keyboard-only flow is a desktop concern');
    test.skip(browserName === 'webkit', 'WebKit does not move focus to selects with Tab by default');
    await page.goto('/moderation');
    const status = page.getByRole('combobox', { name: 'Status', exact: true });
    await status.focus();
    // Changing the value fires change -> auto submit; also confirm Apply is reachable by Tab
    // through the filters in order (status, content type, content and reporter autocompletes)
    const apply = page.getByRole('button', { name: 'Apply filters' });
    const passed: string[] = [];
    for (let i = 0; i < 8 && !(await apply.evaluate((el) => el === document.activeElement)); i++) {
      await page.keyboard.press('Tab');
      passed.push(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.id ?? document.activeElement?.tagName ?? ''));
    }
    await expect(apply, `Tab order from Status: ${passed.join(' → ')}`).toBeFocused();
    expect(passed.length, 'Apply is after the other filters').toBeGreaterThanOrEqual(2);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/moderation\?/);
  });

  test('MOD-06 pagination moves between pages and keeps the filters', async ({ page }) => {
    const api = await listReports(`${PAGED}&limit=1`);
    test.skip(api.total <= 10, 'needs more than one page of pending comment reports (seeded by global setup)');
    await page.goto(`/moderation?${PAGED}`);
    // 10 rows a page by default (owner 2026-12-20)
    await expect(page.getByTestId('report-row')).toHaveCount(10);
    await expect(page.getByTestId('table-pager-range')).toHaveText(new RegExp(`^1–10 of ${api.total}$`));
    await expect(page.getByTestId('page-indicator')).toHaveText(/^Page 1 of \d+$/);
    await expect(page.getByRole('link', { name: 'Previous' })).toHaveCount(0);

    await page.getByRole('link', { name: 'Next' }).click();
    await expect(page).toHaveURL(/page=2/);
    await expect(page).toHaveURL(/status=pending/);
    await expect(page).toHaveURL(/entity_type=comment/);
    await expect(page).toHaveURL(new RegExp(`reason=${PAGINATION_REASON}`));
    await expect(page.getByTestId('page-indicator')).toHaveText(/^Page 2 of \d+$/);
    await expect(page.getByTestId('table-pager-range')).toHaveText(/^11–/);
    await expect(page.getByTestId('report-row').first()).toBeVisible();
    const chips = page.getByTestId('status-chip');
    for (let i = 0; i < (await chips.count()); i++) {
      await expect(chips.nth(i)).toHaveAttribute('data-status', 'pending');
    }

    await page.getByRole('link', { name: 'Previous' }).click();
    await expect(page.getByTestId('page-indicator')).toHaveText(/^Page 1 of \d+$/);
    await expect(page).toHaveURL(/entity_type=comment/);
  });

  test('MOD-06b rows per page: a new size keeps the first row in view, stays in the URL and is remembered', async ({ page }) => {
    const api = await listReports(`${PAGED}&limit=1`);
    test.skip(api.total <= 10, 'needs more than one page of pending comment reports (seeded by global setup)');
    // Page 2 at 10 a page shows rows 11–20; at 25 a page row 11 is on page 1
    await page.goto(`/moderation?${PAGED}&page=2`);
    await expect(page.getByTestId('table-pager-range')).toHaveText(/^11–/);
    await page.getByRole('combobox', { name: 'Rows per page' }).click();
    await page.getByRole('option', { name: '25', exact: true }).click();
    await expect(page).toHaveURL(/pageSize=25/);
    await expect(page).not.toHaveURL(/page=2/);
    await expect(page).toHaveURL(/entity_type=comment/);
    await expect(page.getByTestId('report-row')).toHaveCount(Math.min(25, api.total));
    await expect(page.getByTestId('table-pager-range')).toHaveText(new RegExp(`^1–${Math.min(25, api.total)} of ${api.total}$`));

    // Next keeps the size
    if (api.total > 25) {
      await page.getByRole('link', { name: 'Next' }).click();
      await expect(page).toHaveURL(/pageSize=25/);
      await expect(page.getByTestId('table-pager-range')).toHaveText(/^26–/);
    }

    // Remembered for this table: the plain URL opens on 25, other tables stay on 10
    await page.goto(`/moderation?${PAGED}`);
    await expect(page.getByTestId('report-row')).toHaveCount(Math.min(25, api.total));
    await expect(page.getByRole('combobox', { name: 'Rows per page' })).toHaveAttribute('data-value', '25');

    // Back to 10 for the next runs on this device
    await page.getByRole('combobox', { name: 'Rows per page' }).click();
    await page.getByRole('option', { name: '10', exact: true }).click();
    await expect(page).toHaveURL(/pageSize=10/);
    await expect(page.getByTestId('report-row')).toHaveCount(10);
  });

  test('MOD-06c the list API refuses more than 100 rows instead of clamping', async () => {
    const res = await adminApi('/api/moderation/reports?status=pending&limit=101');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'invalid_request', field: 'limit', max: 100 });
    expect((await adminApi('/api/moderation/reports?status=pending&limit=100')).status).toBe(200);
  });

  test('MOD-07 invalid query values are ignored instead of erroring', async ({ page }) => {
    await page.goto('/moderation?status=bogus&entity_type=nope&page=abc');
    await expect(page.getByTestId('reports-error')).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1, name: 'Moderation Queue' })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Status', exact: true })).toHaveAttribute('data-value', '');
    await expect(page.getByTestId('reports-total')).toBeVisible();
  });

  test('MOD-08 a page past the end shows the empty state', async ({ page }) => {
    await page.goto('/moderation?page=100000');
    await expect(page.getByTestId('reports-empty')).toHaveText('No reports found');
    await expect(page.getByTestId('reports-error')).toHaveCount(0);
  });

  test('MOD-09 type filter offers every reportable entity type', async ({ page }) => {
    await page.goto('/moderation');
    const options = await optionTexts(page.getByRole('combobox', { name: 'Content type', exact: true }));
    expect(options).toEqual(['All types', 'Video', 'Comment', 'Channel', 'Live stream', 'Playlist', 'Post', 'Live chat message', 'Ad']);
    const statuses = await optionTexts(page.getByRole('combobox', { name: 'Status', exact: true }));
    expect(statuses).toEqual(['All statuses', 'Pending', 'Reviewing', 'Resolved', 'Dismissed']);
  });
});
