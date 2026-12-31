import { expect, test, type Page } from '@playwright/test';
import { LANGS, applyTheme, mockApi, signIn, waitForApp, type Mode } from './harness';

/** Shorts in the phone bar and the menu, Explore in More (wiki AUN-FEED-RANKING §10.3). SHORTS_BAR_SHOTS=<folder> keeps pictures. */
const SHOTS = process.env.SHORTS_BAR_SHOTS;
const NAMES = {
  en: { bar: ['Home', 'Shorts', 'Subscriptions', 'You', 'More'], explore: 'Explore' },
  ar: { bar: ['الرئيسية', 'المقاطع القصيرة', 'الاشتراكات', 'أنت', 'المزيد'], explore: 'استكشف' },
};
const phone = (name: string) => name.startsWith('phone');
const bar = (page: Page) => page.locator('nav.tabbar').locator('a, button').filter({ visible: true });

for (const lang of LANGS) {
  test(`${lang}: the bar or the menu has Shorts after Home, and it opens the newest one`, async ({ page }, info) => {
    await mockApi(page);
    await page.goto(`/${lang}`);
    await waitForApp(page);
    const nav = phone(info.project.name) ? page.locator('nav.tabbar') : page.getByTestId('side-nav');
    if (phone(info.project.name)) {
      await expect(bar(page)).toHaveText(NAMES[lang].bar);
      for (const label of await page.locator('nav.tabbar .tb > span').filter({ visible: true }).all()) {
        expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().left >= 0 && el.getBoundingClientRect().right <= innerWidth), 'a label is cut').toBe(true);
      }
    } else expect((await nav.locator('a.nv:not(.aun-more)').allTextContents()).slice(0, 3)).toEqual([NAMES[lang].bar[0], NAMES[lang].bar[1], NAMES[lang].explore]);
    if (SHOTS) {
      for (const mode of ['dark', 'light'] as Mode[]) {
        await applyTheme(page, 'fawanees', mode);
        await page.screenshot({ path: `${SHOTS}/bar-${lang}-${mode}-${info.project.name}.png` });
      }
    }
    const shorts = nav.getByRole('link', { name: NAMES[lang].bar[1] });
    await shorts.click();
    await expect(page).toHaveURL(new RegExp(`/${lang}/shorts/short-1$`));
    await expect(shorts).toHaveAttribute('aria-current', 'page');
    // From another Short it goes back to the newest
    await page.goto(`/${lang}/shorts/short-5`);
    await waitForApp(page);
    await shorts.click();
    await expect(page).toHaveURL(new RegExp(`/${lang}/shorts/short-1$`));
  });

  test(`${lang}: on a phone Explore is first in More, and Home and Search lead to it`, async ({ page }, info) => {
    test.skip(!phone(info.project.name), 'larger screens have Explore in the menu');
    await mockApi(page);
    const explore = new RegExp(`/${lang}/explore$`);
    const more = page.getByTestId('nav-more-tab');
    await page.goto(`/${lang}`);
    await waitForApp(page);
    await more.click();
    const first = page.getByTestId('side-nav').locator('.nv').filter({ visible: true }).first();
    await expect(first).toHaveText(NAMES[lang].explore);
    if (SHOTS) {
      await applyTheme(page, 'fawanees', 'dark');
      await page.screenshot({ path: `${SHOTS}/more-${lang}-dark-${info.project.name}.png` });
    }
    await first.click();
    await expect(page).toHaveURL(explore);
    await expect(more).toHaveAttribute('aria-current', 'page');

    await page.goto(`/${lang}`);
    await waitForApp(page);
    await page.getByTestId('home-explore').click();
    await expect(page).toHaveURL(explore);

    await page.goto(`/${lang}/subscriptions`);
    await waitForApp(page);
    await page.getByTestId('header-search-open').click();
    const link = page.getByTestId('search-explore');
    await expect(link).toBeVisible();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/search-${lang}-${info.project.name}.png` });
    await link.click();
    await expect(page).toHaveURL(explore);
    await expect(page.getByTestId('header-search-sheet')).toBeHidden();

    // With the keyboard: Tab goes from the empty field into the open list
    await page.goto(`/${lang}/subscriptions`);
    await waitForApp(page);
    await page.getByTestId('header-search-open').click();
    await expect(page.getByTestId('header-search-input')).toBeFocused();
    await expect(link).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(link).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(explore);
  });
}

for (const lang of LANGS) {
  test(`${lang}: people who can upload keep Upload in the bar after Shorts, and all six labels fit`, async ({ context, page, baseURL }, info) => {
    test.skip(!phone(info.project.name), 'larger screens have it in the header');
    await signIn(context, baseURL!, { channel: true });
    await mockApi(page);
    await page.goto(`/${lang}`);
    await waitForApp(page);
    await expect(bar(page)).toHaveCount(6);
    await expect(bar(page).nth(2)).toHaveAttribute('data-testid', 'tab-upload');
    expect((await bar(page).allTextContents()).filter((_, at) => at !== 2)).toEqual(NAMES[lang].bar);
    for (const width of [320, 360, 390]) {
      await page.setViewportSize({ width, height: 740 });
      if (SHOTS) await page.locator('nav.tabbar').screenshot({ path: `${SHOTS}/six-${lang}-${width}-${info.project.name}.png` });
      const labels = await bar(page).evaluateAll((tabs) => tabs.map((tab) => {
        const range = document.createRange();
        range.selectNodeContents(tab.querySelector('span')!);
        const text = range.getBoundingClientRect();
        const box = tab.getBoundingClientRect();
        return { text: tab.textContent, inside: box.width >= 44 && box.height >= 44 && text.left >= box.left - 0.5 && text.right <= box.right + 0.5 && box.left >= -0.5 && box.right <= innerWidth + 0.5 && text.bottom <= innerHeight };
      }));
      expect(labels.filter((label) => !label.inside), `labels outside their button at ${width}px`).toEqual([]);
    }
  });
}

test('Shorts pressed again on the newest Short adds nothing to go back through', async ({ page }, info) => {
  await mockApi(page);
  await page.goto('/en/subscriptions');
  await waitForApp(page);
  const shorts = (phone(info.project.name) ? page.locator('nav.tabbar') : page.getByTestId('side-nav')).getByRole('link', { name: 'Shorts' });
  await shorts.click();
  await expect(page).toHaveURL(/\/en\/shorts\/short-1$/);
  await waitForApp(page);
  const before = await page.evaluate(() => history.length);
  for (let press = 0; press < 2; press++) {
    const answer = page.waitForResponse((res) => res.url().includes('/shorts/newest'));
    await shorts.click();
    await answer;
    await expect(page).toHaveURL(/\/en\/shorts\/short-1$/);
    await expect(shorts.locator('[data-opening]')).toHaveCount(0);
  }
  expect(await page.evaluate(() => history.length)).toBe(before);
  await page.goBack();
  await expect(page).toHaveURL(/\/en\/subscriptions$/);
});

test('with a slow API the button is marked at once, and the page of all Shorts opens without waiting for it', async ({ context, page, baseURL }, info) => {
  await signIn(context, baseURL!, { token: 'slow-shorts' });
  await mockApi(page);
  await page.goto('/en/subscriptions');
  await waitForApp(page);
  const shorts = (phone(info.project.name) ? page.locator('nav.tabbar') : page.getByTestId('side-nav')).getByRole('link', { name: 'Shorts' });
  const pressed = Date.now();
  await shorts.click();
  await expect(shorts.locator('[data-opening]')).toHaveCount(1, { timeout: 1000 });
  await expect(page).toHaveURL(/\/en\/shorts$/);
  await expect(page.locator('main').getByRole('heading', { level: 1, name: 'Shorts' })).toBeVisible();
  expect(Date.now() - pressed, 'before the API answered').toBeLessThan(5500);
});

test('when there is no Short to open, it opens the page of all Shorts', async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!, { token: 'no-shorts' });
  await mockApi(page);
  await page.goto('/en/shorts/newest');
  await expect(page).toHaveURL(/\/en\/shorts$/);
  await waitForApp(page);
  await expect(page.locator('main').getByRole('heading', { level: 1, name: 'Shorts' })).toBeVisible();
});

test('a tablet has Explore in its bar', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'one browser is enough');
  await page.setViewportSize({ width: 820, height: 1100 });
  await mockApi(page);
  await page.goto('/en');
  await waitForApp(page);
  await expect(bar(page)).toHaveText(['Home', 'Shorts', 'Explore', 'Subscriptions', 'You']);
});
