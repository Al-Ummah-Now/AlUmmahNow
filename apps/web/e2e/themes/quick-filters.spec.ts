import { expect, test, type Page } from '@playwright/test';
import { LANGS, mockApi, signIn, waitForStreamed } from './harness';

/**
 * Filters show and count at once, also while the server is slow to answer: a second choice right after the first
 * keeps both, and a menu that is open stays open.
 */

/** Holds what the page asks the server for when its address changes; `answer()` lets it through. */
async function slowServer(page: Page): Promise<() => void> {
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await page.route((url) => url.searchParams.has('_rsc'), async (route) => {
    await held;
    await route.continue().catch(() => {}); // the page may be gone by then
  });
  return answer;
}

for (const lang of LANGS) {
  test.describe(lang, () => {
    test.beforeEach(async ({ page, context, baseURL }) => {
      await signIn(context, baseURL!, { channel: true, token: 'c1-credits' });
      await mockApi(page);
    });

    test('Studio: a filter removed just before another is chosen does not come back', async ({ page }, info) => {
      const phone = info.project.name !== 'desktop';
      await page.goto(`/${lang}/studio/c1/content/videos?category=fiqh`);
      await expect(page.getByTestId('studio-video-row').first()).toBeVisible();
      const answer = await slowServer(page);
      if (phone) {
        await page.getByTestId('studio-videos-filters-toggle').click();
        await page.getByTestId('studio-sheet-category-any').click();
        await page.getByTestId('studio-sheet-language-en').click();
        await expect(page.getByTestId('studio-sheet-language-en')).toHaveAttribute('aria-pressed', 'true');
      } else {
        await page.getByTestId('studio-filter-remove-category').click();
        await page.getByTestId('studio-filter-add').click();
        await page.getByTestId('studio-filter-language').click();
        await page.getByTestId('studio-filter-language-en').click();
        await expect(page.getByTestId('studio-filter-chip-language')).toBeVisible();
        await expect(page.getByTestId('studio-filter-chip-category')).toHaveCount(0);
      }
      answer();
      await expect(page).toHaveURL(/\/content\/videos\?language=en$/);
    });

    test('Studio: the filter menu stays open while a removed filter goes', async ({ page }, info) => {
      test.skip(info.project.name !== 'desktop', 'a phone has a sheet, not this menu');
      await page.goto(`/${lang}/studio/c1/content/videos?category=fiqh&language=ar`);
      await expect(page.getByTestId('studio-video-row').first()).toBeVisible();
      const answer = await slowServer(page);
      await page.getByTestId('studio-filter-remove-category').click();
      await page.getByTestId('studio-filter-add').click();
      await page.getByTestId('studio-filter-language').click();
      const choice = page.getByTestId('studio-filter-language-en');
      await expect(choice).toBeVisible();
      answer();
      await expect(page.getByTestId('studio-filter-chip-category')).toHaveCount(0);
      // Whatever the change does to the page has been drawn
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 100)))));
      await expect(choice).toBeVisible();
      await choice.click();
      await expect(page).toHaveURL(/\?language=en$/);
    });

    test('Search: two filters removed one right after the other are both gone', async ({ page }) => {
      await page.goto(`/${lang}/search?q=test&duration=short&language=en&verified=true`);
      await waitForStreamed(page);
      const duration = page.getByTestId('active-filter-duration');
      await expect(duration).toBeVisible();
      const answer = await slowServer(page);
      await duration.click();
      await page.getByTestId('active-filter-language').click();
      await expect(page.getByTestId(/^active-filter-/)).toHaveCount(1);
      answer();
      await expect(page).toHaveURL((url) => url.searchParams.get('q') === 'test' && !url.searchParams.has('duration') && !url.searchParams.has('language') && url.searchParams.has('verified'));
      // Back undoes the last one
      await page.goBack();
      await expect(page.getByTestId('active-filter-language')).toBeVisible();
      await expect(duration).toHaveCount(0);
    });
  });
}
