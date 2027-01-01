import { expect, test, type Page } from '@playwright/test';
import { LANGS, applyTheme, mockApi, signIn, waitForApp } from './harness';

/**
 * A channel's Shorts tab shows tall 9:16 cards with the whole picture, and its placeholders have the same shape. The
 * styles waited on main for an attribute that only a demo branch ever set, so the tab showed wide cards with the heads
 * cut off or tiny. SHORTS_SHOTS=<folder> keeps pictures of the tab.
 */
const SHOTS = process.env.SHORTS_SHOTS;
const CARDS = '[data-testid="tabpanel-shorts"] [data-testid="video-card"]';

/** Tall pictures with a mark near each end, so a cut one shows; short-2 has a wide one. From the API's address or the site's own */
async function answerPictures(page: Page) {
  await page.route(/\/thumb\//, (route) => {
    const name = new URL(route.request().url()).pathname;
    const hue = (Number(/(\d+)\.\w+$/.exec(name)?.[1]) * 47) % 360;
    const [width, height] = name.includes('/short-2.') ? [640, 360] : [360, 640];
    const person = `<circle cx="${width / 2}" cy="${height * 0.14}" r="${height * 0.09}" fill="#f4d9b8"/><rect x="${width / 2 - 70}" y="${height * 0.25}" width="140" height="${height * 0.5}" rx="40" fill="hsl(${hue + 60} 40% 55%)"/><rect x="${width * 0.17}" y="${height * 0.89}" width="${width * 0.66}" height="${height * 0.05}" rx="12" fill="#fff"/>`;
    return route.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="hsl(${hue} 45% 32%)"/>${person}</svg>` });
  });
}

const url = (lang: string) => `/${lang}/channels/c7?tab=shorts`;

const boxes = (page: Page, selector: string) => page.locator(selector).evaluateAll((items) => items.map((item) => {
  const { x, y, width, height } = item.getBoundingClientRect();
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}));

for (const lang of LANGS) {
  test(`${lang}: the Shorts tab shows tall cards with the whole picture`, async ({ context, page, baseURL }, info) => {
    await signIn(context, baseURL!);
    await mockApi(page);
    await answerPictures(page);
    await page.goto(url(lang));
    await applyTheme(page, 'fawanees', 'dark');
    const cards = page.locator(CARDS);
    await expect(cards).toHaveCount(10);
    await expect.poll(() => cards.first().getByTestId('thumbnail-image').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    if (SHOTS) {
      await cards.first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${SHOTS}/shorts-tab-${lang}-dark-${info.project.name}-${process.env.SHOT_NAME ?? 'after'}.png`, fullPage: true });
    }

    const pictures = await boxes(page, `${CARDS} > :first-child`);
    for (const { width, height } of pictures) expect(width / height).toBeCloseTo(9 / 16, 1);
    const inFirstRow = pictures.filter(({ y }) => y === pictures[0].y).length;
    if (info.project.name.startsWith('phone')) expect(inFirstRow).toBe(2);
    else expect(inFirstRow).toBeGreaterThanOrEqual(4);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // The picture itself: a tall one fills its box, a wide one is shown whole
    await cards.nth(1).scrollIntoViewIfNeeded();
    await expect(cards.nth(0).getByTestId('thumbnail-image')).toHaveAttribute('data-fit', 'cover');
    await expect(cards.nth(1).getByTestId('thumbnail-image')).toHaveAttribute('data-fit', 'contain');

    // Two lines of a long title, then the views when there are any. Nothing the tab already says
    const title = await cards.first().locator('h3').evaluate((h) => h.clientHeight / parseFloat(getComputedStyle(h).lineHeight));
    expect(title).toBeCloseTo(2, 0);
    await expect(cards.first()).toContainText(lang === 'ar' ? 'مشاهدة' : 'views');
    await expect(cards.nth(2)).not.toContainText(lang === 'ar' ? /مشاهد/ : /view/i);
    // (a screen reader hears the channel: wiki AUN-FEED-RANKING §10.5)
    const shown = await cards.evaluateAll((all) => all.map((card) => [...card.querySelectorAll('h3, p')].map((line) => line.textContent).join(' ')));
    expect(shown.filter((words) => /Noor Channel|قناة نور|shorts/i.test(words))).toEqual([]);
    for (const { width } of await boxes(page, `${CARDS} .sr-only`)) expect(width).toBeLessThanOrEqual(1);

    await expect(cards.first()).toHaveAttribute('href', `/${lang}/shorts/short-1?channel=c7`);
    await cards.first().click();
    await expect(page).toHaveURL(new RegExp(`/${lang}/shorts/short-1\\?channel=c7$`));
  });
}

test('the menu button sits under the picture, not on it', async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  await mockApi(page);
  await page.goto(url('en'));
  await waitForApp(page);
  // Both in one look: the page may still settle between two
  const gap = await page.locator(CARDS).first().evaluate((card) => card.parentElement!.querySelector('[data-testid="video-card-menu"]')!.getBoundingClientRect().top - card.firstElementChild!.getBoundingClientRect().bottom);
  expect(gap).toBeGreaterThanOrEqual(-1);
  expect(gap).toBeLessThan(30);
});

test('the placeholders have the shape of the cards: nothing jumps when they come', async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!, { token: 'late-shorts' });
  await mockApi(page);
  await page.goto(url('en'), { waitUntil: 'commit' });
  const waiting = '[data-testid="tabpanel-shorts"] [data-testid="video-skeleton"]';
  await expect(page.locator(waiting).first()).toBeVisible();
  const before = await boxes(page, waiting);
  await expect(page.locator(CARDS)).toHaveCount(10);
  const after = await boxes(page, CARDS);
  for (const [i, box] of before.entries()) {
    expect(Math.abs(box.x - after[i].x), 'x').toBeLessThanOrEqual(1);
    expect(Math.abs(box.width - after[i].width), 'width').toBeLessThanOrEqual(1);
    expect(Math.abs(box.height - after[i].height), 'height').toBeLessThanOrEqual(2);
  }
});

test('other lists show a tall picture whole in their wide cards', async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  await mockApi(page);
  await answerPictures(page);
  for (const path of ['/en/search?q=tall', '/en/history', '/en/library/watch-later', '/en/library/liked', '/en/videos', '/en/video/v1']) {
    await page.goto(path);
    await waitForApp(page);
    const pictures = page.getByTestId('thumbnail-image').filter({ visible: true });
    await pictures.first().scrollIntoViewIfNeeded();
    const wide = () => pictures.evaluateAll((all) => all.filter((img) => {
      const { width, height } = img.getBoundingClientRect();
      return width > height && (img as HTMLImageElement).naturalHeight > (img as HTMLImageElement).naturalWidth;
    }).map((img) => getComputedStyle(img).objectFit));
    await expect.poll(async () => (await wide()).length, { message: path }).toBeGreaterThan(0);
    await expect.poll(async () => (await wide()).filter((fit) => fit !== 'contain'), { message: path }).toEqual([]);
  }
});
