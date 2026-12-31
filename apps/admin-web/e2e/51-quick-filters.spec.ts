/**
 * Two choices in a list right after each other both count, also when the server has not answered the first one yet:
 * the second starts from the first, not from the address before it. For the lists the server draws (filters as a form,
 * tabs, sort, rows per page). Reads only; every list may be empty.
 */
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { openTab, waitForHydration } from './support/ui';

/** Holds back every page the router asks for until `release` */
async function holdAnswers(page: Page) {
  let release!: () => void;
  const released = new Promise<void>((done) => { release = done; });
  let held = 0;
  await page.route('**/*', async (route) => {
    const r = route.request();
    if (r.headers()['rsc'] !== '1' || r.headers()['next-router-prefetch']) return route.fallback();
    held += 1;
    await released;
    return route.continue().catch(() => undefined);
  });
  return { release, held: () => held };
}

const select = (form: Locator, name: string) => form.locator(`xpath=.//input[@name="${name}"]/..//button[@role="combobox"]`);
async function choose(control: Locator, value: string) {
  const list = control.page().locator(`[id="${await control.getAttribute('aria-controls')}"]`);
  await control.click();
  await list.locator(`[role="option"][data-value="${value}"]`).click();
}
const query = (page: Page) => Object.fromEntries([...new URL(page.url()).searchParams].filter(([, value]) => value !== '').sort());

test.describe('two quick choices in a list the server draws', () => {
  const AI = '/moderation/ai';

  test('QF-01: a filter removed just before another page size stays removed', async ({ page }) => {
    await page.goto(`${AI}?category=S10&type=video_comment&pageSize=25`);
    const form = page.getByTestId('ai-filters');
    await waitForHydration(select(form, 'category'));
    const answers = await holdAnswers(page);
    await choose(select(form, 'category'), '');
    await expect.poll(answers.held).toBeGreaterThan(0);
    await choose(page.getByTestId('table-pager-size'), '50');
    answers.release();
    await expect.poll(() => query(page)).toEqual({ type: 'video_comment', pageSize: '50' });
  });

  test('QF-02: a filter chosen just before another tab stays', async ({ page }) => {
    await page.goto(AI);
    const form = page.getByTestId('ai-filters');
    await waitForHydration(select(form, 'type'));
    const answers = await holdAnswers(page);
    await choose(select(form, 'type'), 'video_comment');
    await expect.poll(answers.held).toBeGreaterThan(0);
    await openTab(page, 'ai', 'all');
    answers.release();
    await expect.poll(() => query(page)).toEqual({ tab: 'all', type: 'video_comment' });
  });

  test('QF-03: a page size chosen just before a filter stays', async ({ page }) => {
    await page.goto(`${AI}?pageSize=25`);
    const form = page.getByTestId('ai-filters');
    await waitForHydration(select(form, 'type'));
    const answers = await holdAnswers(page);
    await choose(page.getByTestId('table-pager-size'), '50');
    await expect.poll(answers.held).toBeGreaterThan(0);
    await choose(select(form, 'type'), 'video_comment');
    answers.release();
    await expect.poll(() => query(page)).toEqual({ type: 'video_comment', pageSize: '50' });
  });

  test('QF-04: two filters of one form both count', async ({ page }) => {
    await page.goto(`${AI}?category=S10`);
    const form = page.getByTestId('ai-filters');
    await waitForHydration(select(form, 'type'));
    const answers = await holdAnswers(page);
    await choose(select(form, 'category'), '');
    await expect.poll(answers.held).toBeGreaterThan(0);
    await choose(select(form, 'type'), 'video_comment');
    answers.release();
    await expect.poll(() => query(page)).toEqual({ type: 'video_comment' });
  });

  test('QF-05: a filter removed just before another view stays removed', async ({ page }) => {
    await page.goto('/contact?topic=general&status=open');
    const form = page.getByTestId('contact-filters');
    await waitForHydration(select(form, 'topic'));
    const answers = await holdAnswers(page);
    await choose(select(form, 'topic'), '');
    await expect.poll(answers.held).toBeGreaterThan(0);
    await page.getByTestId('saved-view-all').click();
    answers.release();
    await expect.poll(() => query(page)).toEqual({});
  });

  test('QF-06: what is typed while a choice loads is still there after it', async ({ page }) => {
    await page.goto('/contact');
    const form = page.getByTestId('contact-filters');
    await waitForHydration(select(form, 'topic'));
    const answers = await holdAnswers(page);
    await choose(select(form, 'topic'), 'general');
    await expect.poll(answers.held).toBeGreaterThan(0);
    await page.getByTestId('contact-search-input').fill('schedule');
    answers.release();
    await expect.poll(() => query(page)).toEqual({ topic: 'general' });
    await expect(page.getByTestId('contact-search-input')).toHaveValue('schedule');
  });

  test('QF-07: a list of choices stays open when the answer to the one before comes', async ({ page }) => {
    await page.goto(AI);
    const form = page.getByTestId('ai-filters');
    await waitForHydration(select(form, 'type'));
    const answers = await holdAnswers(page);
    await choose(select(form, 'type'), 'video_comment');
    await expect.poll(answers.held).toBeGreaterThan(0);
    await select(form, 'category').click();
    await expect(select(form, 'category')).toHaveAttribute('aria-expanded', 'true');
    answers.release();
    await expect.poll(() => query(page)).toEqual({ type: 'video_comment' });
    await expect(select(form, 'category')).toHaveAttribute('aria-expanded', 'true');
  });
});
