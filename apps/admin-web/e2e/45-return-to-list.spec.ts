/**
 * A back link opens the list as it was left: its tab, filters and page, the same address the browser's Back gives,
 * also after a reload and after an action that ends the item. Opened directly, an item goes back to the plain list.
 * (The Videos list has its own test: LIST-01 in 16-videos-list.spec.ts.)
 *
 * Data: eleven decided reviews, eleven kids checks and two read contact messages with this run's marker, in the
 * stack's databases, deleted afterwards.
 */
import crypto from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { E2E_ENTITY_PREFIX, LOCAL_STACK } from './support/env';
import { stackSql } from './support/local-stack';
import { waitForHydration } from './support/ui';

const REPORTS = 'al-ummah-now-reports';
const SEARCH = 'al-ummah-now-search';
const hex = crypto.randomBytes(6).toString('hex');
const ids = (kind: string, count: number) => Array.from({ length: count }, (_, i) => `${E2E_ENTITY_PREFIX}rt-${kind}-${hex}-${String(i).padStart(2, '0')}`);
const reviews = ids('review', 11);
const kids = ids('kids', 11);
const messages = ids('contact', 2);
/** The kids checks' own category: its list holds only this run's */
const category = `e2e_${hex}`;
const list = (values: string[]) => values.map((v) => `'${v}'`).join(', ');

const address = (page: Page) => page.url().slice(new URL(page.url()).origin.length);

/** Opens `item` and comes back with the page's back link, the browser's Back, and the back link after a reload. */
async function comesBack(page: Page, item: Locator, back: Locator) {
  const left = address(page);
  for (const way of ['link', 'browser', 'link after a reload'] as const) {
    await item.click();
    await expect(back).toBeVisible();
    expect(address(page)).not.toBe(left);
    if (way === 'link after a reload') await page.reload();
    if (way === 'browser') await page.goBack();
    else {
      await waitForHydration(back);
      await back.click();
    }
    await expect.poll(() => address(page), { message: `back by ${way}` }).toBe(left);
    await expect(item).toBeVisible();
  }
}

test.describe('back to the list as it was left', () => {
  // One worker: beforeAll runs once per worker, and two sets would share the pages
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    test.skip(!LOCAL_STACK, 'Seeds the reports and search databases through the local stack');
    const now = Date.now();
    const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    // A day ahead: decided last, so they stay together on top of History whatever else is there
    await stackSql(
      REPORTS,
      `INSERT INTO content_reviews (id, subject_type, subject_id, status, mode, route, decision, created_at, checked_at, decided_at, updated_at) VALUES ${reviews
        .map((id, i) => `('${id}', 'video', '${id}-video', 'approved', 'enforce', 'hold', 'approve', '${at(60)}', '${at(50)}', '${at(i - 1440)}', '${at(i - 1440)}')`)
        .join(', ')}`,
    );
    await stackSql(
      SEARCH,
      `INSERT INTO kids_checks (video_id, category, state, decided_by, decided_at, created_at, updated_at) VALUES ${kids.map((id, i) => `('${id}', '${category}', 'suitable', 'ai', ${now}, ${now}, ${now - i * 1000})`).join(', ')}`,
    );
    await stackSql(
      REPORTS,
      `INSERT INTO contact_messages (id, status, topic, name, email, message, locale, ip_hash, read_at, created_at, updated_at) VALUES ${messages
        .map((id, i) => `('${id}', 'open', 'general', 'Return ${i} ${hex}', 'sender-${hex}@e2e.example', 'Where is the schedule ${hex}?', 'en', 'h-${hex}', '${at(1)}', '${at(5 + i)}', '${at(5 + i)}')`)
        .join(', ')}`,
    );
  });

  test.afterAll(async () => {
    if (!LOCAL_STACK) return;
    await stackSql(REPORTS, `DELETE FROM content_reviews WHERE id IN (${list(reviews)})`);
    await stackSql(SEARCH, `DELETE FROM kids_checks WHERE video_id IN (${list(kids)})`);
    await stackSql(REPORTS, `DELETE FROM contact_messages WHERE id IN (${list(messages)})`);
    // The deleted message's audit row (lib/trash-audit.ts)
    await stackSql(REPORTS, `DELETE FROM site_settings_log WHERE key LIKE '%${hex}%'`);
  });

  test('RT-01 Videos in review: the History tab, its page and page size', async ({ page }) => {
    await page.goto('/moderation/review?tab=history&pageSize=10');
    await expect(page.locator(`[href="/moderation/review/${reviews[0]}"]`).first()).toBeVisible();
    await page.getByTestId('review-pager-next').click();
    await expect(page).toHaveURL(/tab=history&pageSize=10&cursor=/);
    await comesBack(page, page.locator(`[href="/moderation/review/${reviews[10]}"]`).first(), page.getByTestId('review-back'));
  });

  test('RT-02 Kids check: the view, category and page', async ({ page }) => {
    await page.goto(`/moderation/review/kids?view=suitable&category=${category}&pageSize=10`);
    await expect(page.getByTestId('kids-row')).toHaveCount(10);
    await page.getByTestId('kids-pager-next').click();
    await expect(page).toHaveURL(/page=2/);
    await comesBack(page, page.locator(`[data-video-id="${kids[10]}"]`).getByTestId('kids-row-open'), page.getByTestId('kids-back'));
  });

  test('RT-03 Contact: the search, by the link and after deleting a message', async ({ page }) => {
    const left = `/contact?q=${hex}`;
    await page.goto(left);
    await expect(page.getByTestId('contact-row')).toHaveCount(2);
    const row = (id: string) => page.locator(`[data-testid="contact-row"][data-message-id="${id}"]`);
    await comesBack(page, row(messages[0]).getByTestId('contact-row-link'), page.getByTestId('contact-back'));

    await row(messages[0]).getByTestId('contact-row-link').click();
    await waitForHydration(page.getByTestId('contact-delete'));
    await page.getByTestId('contact-delete').click();
    await expect.poll(() => address(page)).toBe(left);
    await expect(page.getByTestId('contact-row')).toHaveCount(1);
  });

  test('RT-04 opened directly, an item goes back to the plain list; in a new tab, to the list it was opened from', async ({ page, context }) => {
    const item = `/moderation/review/${reviews[0]}`;
    await page.goto(item);
    await expect(page.getByTestId('review-back')).toHaveAttribute('href', '/moderation/review');

    await page.goto('/moderation/review?tab=history');
    const [opened] = await Promise.all([context.waitForEvent('page'), page.locator(`[href="${item}"]`).first().click({ modifiers: ['ControlOrMeta'] })]);
    await expect(opened.getByTestId('review-back')).toHaveAttribute('href', '/moderation/review?tab=history');
    await opened.close();
  });

  test('RT-05 a tab that is part of a page is in the address: a reload and Back keep it', async ({ page }) => {
    await page.goto('/app-config');
    const tab = page.getByTestId('app-config-tab-flags');
    await waitForHydration(tab);
    await tab.click();
    await expect(page).toHaveURL(/tab=flags/);
    // Tabs without a page of their own are buttons: the current one is pressed
    await page.reload();
    await expect(tab).toHaveAttribute('aria-pressed', 'true');
    await page.goto('/moderation/review');
    await page.goBack();
    await expect(page).toHaveURL(/tab=flags/);
    await expect(tab).toHaveAttribute('aria-pressed', 'true');
  });
});
