import { expect, test, type Page } from '@playwright/test';
import { LANGS, applyTheme, localGet, mockApi, signIn, waitForApp, type Mode } from './harness';

/** The row of Shorts on Home and the page with all of them (wiki AUN-FEED-RANKING §10.2). HOME_SHORTS_SHOTS=<folder> keeps pictures. */
const SHOTS = process.env.HOME_SHORTS_SHOTS;
const ROW = '[data-testid="home-shorts"]';
const CARDS = `${ROW} [data-testid="video-card"]`;
const NAME = { en: 'Shorts', ar: 'المقاطع القصيرة' };

/** Tall pictures with a mark near each end, so a cut one shows; short-2 has a wide one */
async function answerPictures(page: Page) {
  await page.route(/\/thumb\//, (route) => {
    const name = new URL(route.request().url()).pathname;
    const hue = (Number(/(\d+)\.\w+$/.exec(name)?.[1]) * 47) % 360;
    const [width, height] = !name.includes('/short-') || name.includes('/short-2.') ? [640, 360] : [360, 640];
    return route.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="hsl(${hue} 45% 32%)"/><circle cx="${width / 2}" cy="${height * 0.14}" r="${height * 0.09}" fill="#f4d9b8"/><rect x="${width * 0.17}" y="${height * 0.89}" width="${width * 0.66}" height="${height * 0.05}" rx="12" fill="#fff"/></svg>` });
  });
}

const boxes = (page: Page, selector: string) => page.locator(selector).evaluateAll((items) => items.map((item) => {
  const { x, y, width, height } = item.getBoundingClientRect();
  return { x, y, width, height };
}));

for (const lang of LANGS) {
  test(`${lang}: tall cards after the first row of videos, and no Short in the other lists`, async ({ context, page, baseURL }, info) => {
    await signIn(context, baseURL!, { token: 'home-shorts' });
    await mockApi(page);
    await answerPictures(page);
    await page.goto(`/${lang}`);
    await applyTheme(page, 'fawanees', 'dark');
    const rows = page.getByTestId('home-rails').getByRole('region');
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(1)).toHaveAccessibleName(NAME[lang]);
    const cards = page.locator(CARDS);
    await expect(cards).toHaveCount(12);
    expect(await cards.evaluateAll((all) => all.map((card) => card.getAttribute('data-video-id')))).toEqual(Array.from({ length: 12 }, (_, i) => `short-${i + 1}`));
    expect(await page.locator('main [data-video-id^="short-"]').count(), 'Shorts on the page').toBe(12);

    for (const { width, height } of await boxes(page, `${CARDS} > :first-child`)) expect(width / height).toBeCloseTo(9 / 16, 1);
    const all = await boxes(page, CARDS);
    for (const { height } of all) expect(Math.abs(height - all[0].height), 'the cards end at one height').toBeLessThanOrEqual(1);
    expect(lang === 'ar' ? all[0].x > all[1].x : all[0].x < all[1].x, 'the first card is where reading starts').toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await cards.first().scrollIntoViewIfNeeded();
    await expect(cards.nth(0).getByTestId('thumbnail-image')).toHaveAttribute('data-fit', 'cover');
    await expect(cards.nth(1).getByTestId('thumbnail-image')).toHaveAttribute('data-fit', 'contain');
    if (lang === 'ar') await expect(cards.first()).toContainText('تذكرة قصيرة بالصبر');
    await expect(cards.nth(1)).toContainText(lang === 'ar' ? 'مشاهدة' : 'views');
    await expect(cards.nth(2)).not.toContainText(lang === 'ar' ? /مشاهد/ : /view/i);
    if (SHOTS) {
      for (const mode of ['dark', 'light'] as Mode[]) {
        await applyTheme(page, 'fawanees', mode);
        await page.locator(ROW).evaluate((row) => window.scrollTo({ top: row.getBoundingClientRect().top + scrollY - 330, behavior: 'instant' }));
        await expect.poll(() => page.locator(`${ROW} img`).evaluateAll((all) => (all as HTMLImageElement[]).slice(0, 2).every((img) => img.naturalWidth > 0))).toBe(true);
        await page.screenshot({ path: `${SHOTS}/home-row-${lang}-${mode}-${info.project.name}.png` });
      }
    }

    await cards.nth(1).click();
    await expect(page).toHaveURL(new RegExp(`/${lang}/shorts/short-2$`));
  });

  test(`${lang}: See all shows every Short, more on scrolling`, async ({ context, page, baseURL, request }, info) => {
    expect(await (await localGet(request, `/${lang}/shorts`)).text(), 'the first page is in the HTML').toContain('data-video-id="short-20"');
    await signIn(context, baseURL!, { token: 'home-shorts' });
    await mockApi(page);
    await answerPictures(page);
    await page.goto(`/${lang}`);
    await waitForApp(page);
    await page.locator(ROW).getByTestId('home-rail-all').click();
    await expect(page).toHaveURL(new RegExp(`/${lang}/shorts$`));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(NAME[lang]);
    const cards = page.getByTestId('all-shorts').getByTestId('video-card');
    await expect(cards.nth(19)).toBeAttached();
    if (SHOTS) {
      for (const mode of ['dark', 'light'] as Mode[]) {
        await applyTheme(page, 'fawanees', mode);
        await page.evaluate(() => window.scrollTo(0, 0));
        await expect.poll(() => cards.locator('img').evaluateAll((all) => (all as HTMLImageElement[]).slice(0, 2).every((img) => img.naturalWidth > 0))).toBe(true);
        await page.screenshot({ path: `${SHOTS}/all-shorts-${lang}-${mode}-${info.project.name}.png` });
      }
    }
    await cards.nth(19).scrollIntoViewIfNeeded();
    await expect(cards).toHaveCount(26);
    await expect(page.getByTestId('tab-load-more')).toHaveCount(0);
  });
}

test('three Shorts are no row, and leave no gap', async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!, { token: 'few-shorts' });
  await mockApi(page);
  await page.goto('/en');
  await waitForApp(page);
  await expect(page.getByTestId('home-rail')).toHaveCount(2);
  await expect(page.locator(ROW)).toHaveCount(0);
  const [first, second] = await boxes(page, '[data-testid="home-rail"]');
  expect(second.y - first.y - first.height).toBeLessThan(60);
});

test('when the Shorts cannot be read, Home shows its videos and says nothing', async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!, { token: 'no-shorts' });
  await mockApi(page);
  await page.goto('/en');
  await waitForApp(page);
  await expect(page.getByTestId('home-rail')).toHaveCount(2);
  await expect(page.getByTestId('video-grid').getByTestId('video-card')).toHaveCount(12);
  await expect(page.locator(ROW)).toHaveCount(0);
  await expect(page.locator('main').getByRole('alert')).toHaveCount(0);
});

test('with no videos the empty Home stays as it is', async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!, { token: 'no-videos' });
  await mockApi(page);
  await page.goto('/en');
  await waitForApp(page);
  await expect(page.getByTestId('home-empty')).toBeVisible();
  await expect(page.locator(ROW)).toHaveCount(0);
});

test('a guest sees the row without the channels they blocked', async ({ context, page }) => {
  await mockApi(page);
  await context.addInitScript(() => {
    try { localStorage.setItem('aun:viewer-blocks:v1', JSON.stringify([{ kind: 'channel', id: 'c9', name: 'Another channel', blockedAt: '2026-01-01T00:00:00.000Z' }])); } catch { /* storage blocked */ }
  });
  await page.goto('/en');
  await waitForApp(page);
  await expect(page.locator(CARDS)).toHaveCount(8);
  await expect(page.locator(`${ROW} [data-video-id="short-3"]`)).toHaveCount(0);
  await page.goto('/en/shorts');
  await waitForApp(page);
  await expect(page.locator('[data-video-id="short-3"]')).toHaveCount(0);
  await expect(page.locator('[data-video-id="short-4"]')).toHaveCount(1);
});

for (const lang of LANGS) test(`${lang}: the row takes the place kept for it when it comes late`, async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!, { token: 'late-home' });
  await mockApi(page);
  await page.goto(`/${lang}`, { waitUntil: 'commit' });
  const waiting = page.getByTestId('home-shorts-loading');
  await expect(waiting).toBeVisible();
  const before = (await waiting.boundingBox())!;
  await expect(page.locator(CARDS)).toHaveCount(12);
  const after = (await page.locator(ROW).boundingBox())!;
  expect(Math.abs(after.height - before.height)).toBeLessThanOrEqual(1);
  // A long count stays on one line, whatever the font
  await page.locator(CARDS).nth(9).locator('p').evaluate((line) => { line.textContent = 'مشاهدة '.repeat(20); });
  expect((await page.locator(ROW).boundingBox())!.height).toBeCloseTo(after.height, 0);
});
