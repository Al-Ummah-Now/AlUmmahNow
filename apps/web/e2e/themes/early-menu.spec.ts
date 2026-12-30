import { expect, test } from '@playwright/test';
import { LANGS, mockApi, signIn } from './harness';

/**
 * The page is on screen before its scripts are there. A menu that opens on the press itself (Studio's
 * "Add filter") is opened as soon as they are, once, and its filter works. The scripts are held until the press.
 */
for (const lang of LANGS) {
  test(`${lang}: Studio's filter menu pressed before the page is ready opens`, async ({ page, context, baseURL }, info) => {
    test.skip(info.project.name !== 'desktop', 'on a phone the button is not shown before the page is ready');
    await signIn(context, baseURL!, { channel: true, token: 'c1-credits' });
    await mockApi(page);
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(/\/_next\/static\/.*\.js/, async (route) => {
      await held;
      await route.continue().catch(() => {}); // the page may be gone by then
    });
    await page.goto(`/${lang}/studio/c1/content/videos`, { waitUntil: 'commit' });
    const add = page.getByTestId('studio-filter-add');
    await add.click();
    await expect(add).toHaveAttribute('aria-expanded', 'false');
    release();
    await expect(page.getByRole('menu')).toBeVisible();
    await page.getByRole('menuitemcheckbox').first().click();
    await expect(page).toHaveURL(/\?\w+=/);
  });
}
