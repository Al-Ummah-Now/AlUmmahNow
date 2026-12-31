import { expect, test, type Page } from '@playwright/test';
import { consentCookie } from '../test-utils/consent';
import { LANGS, applyTheme, mockApi, signIn, waitForApp, type Mode } from './harness';

/** The full-screen player of Shorts (wiki AUN-FEED-RANKING §10.4). SHORT_PLAYER_SHOTS=<folder> keeps pictures. */
const SHOTS = process.env.SHORT_PLAYER_SHOTS;
// The mock server's streams are at an address the site's policy does not allow; WebKit plays them itself, from there
test.use({ bypassCSP: true });
const isPhone = (name: string) => name.startsWith('phone');
const TEXT = {
  en: { shorts: 'Shorts', more: ['Report', 'Block channel'], next: 'Next Short' },
  ar: { shorts: 'المقاطع القصيرة', more: ['إبلاغ', 'حظر القناة'], next: 'المقطع القصير التالي' },
};

async function open(page: Page, origin: string, to: string) {
  await page.context().addCookies([consentCookie(origin)]);
  await mockApi(page);
  await page.goto(to);
  await waitForApp(page);
}
const at = (lang: string, id: string) => new RegExp(`/${lang}/shorts/${id}(\\?[^#]*)?$`);
const ready = (page: Page) => expect(page.locator('.short-stage .custom-video-player')).toBeVisible({ timeout: 30_000 });
const box = async (page: Page, selector: string) => (await page.locator(selector).first().boundingBox())!;

/** A vertical swipe on the page (dy < 0: up, the next one) */
const swipe = (page: Page, dy: number) => page.evaluate((delta) => {
  const target = document.querySelector('.short-stage')!;
  const fire = (type: string, y: number) => {
    const event = new Event(type, { bubbles: true });
    const point = [{ clientX: 180, clientY: y, identifier: 1 }];
    Object.defineProperty(event, 'touches', { value: type === 'touchstart' ? point : [] });
    Object.defineProperty(event, 'changedTouches', { value: point });
    target.dispatchEvent(event);
  };
  fire('touchstart', 420);
  fire('touchend', 420 + delta);
}, dy);

for (const lang of LANGS) {
  test(`${lang}: the player fills its place, whole and with everything in reach`, async ({ page, baseURL }, info) => {
    await open(page, baseURL!, `/${lang}/shorts/short-1`);
    await ready(page);
    const view = page.viewportSize()!;
    const stage = await box(page, '.short-stage');
    const frame = await box(page, '.short-stage .custom-video-player');
    const nav = page.locator(isPhone(info.project.name) ? 'nav.tabbar' : '[data-testid=side-nav]');
    await expect(nav).toBeVisible();
    await expect(nav.getByRole('link', { name: TEXT[lang].shorts })).toHaveAttribute('aria-current', 'page');
    if (isPhone(info.project.name)) {
      const bar = (await nav.boundingBox())!;
      expect([Math.round(stage.x), Math.round(stage.y), Math.round(stage.width)]).toEqual([0, 0, view.width]);
      expect(Math.abs(stage.y + stage.height - bar.y)).toBeLessThanOrEqual(1);
      expect([frame.width, frame.height].map(Math.round)).toEqual([stage.width, stage.height].map(Math.round));
      await expect(page.getByTestId('short-search')).toBeVisible();
    } else {
      expect(frame.width / frame.height).toBeCloseTo(9 / 16, 1);
      expect(Math.abs(frame.x + frame.width / 2 - (stage.x + stage.width / 2))).toBeLessThanOrEqual(2);
      await expect(page.locator('header.ah')).toBeVisible();
      const [column, details] = [await box(page, '.short-actions'), await box(page, '.watch-details')];
      expect(lang === 'ar' ? column.x + column.width <= frame.x : column.x >= frame.x + frame.width, 'the buttons stand beside the video').toBe(true);
      expect(details.y).toBeGreaterThanOrEqual(frame.y + frame.height - 1);
    }
    // Nothing off the screen, and nothing over anything else
    const parts = ['.short-actions', '.watch-details', '[data-testid=short-back]'];
    const boxes = await Promise.all(parts.map((part) => box(page, part)));
    for (const [i, b] of boxes.entries()) {
      expect(b.x >= 0 && b.y >= 0 && b.x + b.width <= view.width + 1 && b.y + b.height <= view.height + 1, `${parts[i]} is on the screen`).toBe(true);
      for (const [j, o] of boxes.entries()) if (j > i) expect(b.x < o.x + o.width && o.x < b.x + b.width && b.y < o.y + o.height && o.y < b.y + b.height, `${parts[i]} over ${parts[j]}`).toBe(false);
    }
    await expect.poll(() => page.locator('.short-stage video').first().evaluate((v: HTMLVideoElement) => v.currentTime), { message: 'it starts by itself', timeout: 20_000 }).toBeGreaterThan(0);
    if (SHOTS) {
      for (const mode of ['dark', 'light'] as Mode[]) {
        await applyTheme(page, 'fawanees', mode);
        await page.screenshot({ path: `${SHOTS}/player-${lang}-${mode}-${info.project.name}.png` });
      }
    }
  });

  test(`${lang}: More has what applies to a guest, and Comments opens over the player`, async ({ page, baseURL }, info) => {
    await open(page, baseURL!, `/${lang}/shorts/short-1`);
    await ready(page);
    await page.getByTestId('watch-more-button').click();
    const items = page.getByRole('menu').getByRole('menuitem');
    await expect(items.first()).toBeVisible();
    expect((await items.allTextContents()).slice(0, 2)).toEqual(TEXT[lang].more);
    await expect(page.getByTestId('short-more-save')).toHaveCount(0);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/player-more-${lang}-${info.project.name}.png` });
    await page.keyboard.press('Escape');
    await page.getByTestId('video-comments-count').click();
    await expect(page.getByTestId('short-comments')).toBeVisible();
    await expect(page.getByTestId('comments-section')).toBeVisible();
    // Keys belong to the sheet while it is open
    await page.keyboard.press('ArrowDown');
    await expect(page).toHaveURL(at(lang, 'short-1'));
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/player-comments-${lang}-${info.project.name}.png` });
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('short-comments')).toHaveCount(0);
    // A guest reports on the page for it
    await page.getByTestId('watch-more-button').click();
    await page.getByTestId('watch-more-report').click();
    await expect(page).toHaveURL(new RegExp(`/${lang}/report\\?type=video&id=short-1$`));
  });
}

test('on to the next Short and back by button, key and swipe; Back returns to where it was opened', async ({ page, baseURL }, info) => {
  await open(page, baseURL!, '/en/shorts');
  await page.locator('[data-shorts-grid] a[href$="/shorts/short-2"]').first().click();
  await expect(page).toHaveURL(at('en', 'short-2'));
  await ready(page);
  await page.evaluate(() => { (document.querySelector('.short-stage video') as HTMLVideoElement & { __kept?: boolean }).__kept = true; });
  await page.keyboard.press('ArrowDown');
  await expect(page).toHaveURL(at('en', 'short-3'));
  await swipe(page, -200);
  await expect(page).toHaveURL(at('en', 'short-4'));
  await swipe(page, 200);
  await expect(page).toHaveURL(at('en', 'short-3'));
  await swipe(page, -30);
  await expect(page).toHaveURL(at('en', 'short-3'));
  if (!isPhone(info.project.name)) {
    await page.getByTestId('shorts-next').click();
    await expect(page).toHaveURL(at('en', 'short-4'));
    await page.getByTestId('shorts-prev').click();
    await expect(page).toHaveURL(at('en', 'short-3'));
  }
  expect(await page.evaluate(() => (document.querySelector('.short-stage video') as HTMLVideoElement & { __kept?: boolean }).__kept), 'the player element stays').toBe(true);
  await page.getByTestId('short-back').click();
  await expect(page).toHaveURL(/\/en\/shorts$/);
});

test('Back returns to the same card on the page of all Shorts, past its first page', async ({ page, baseURL }) => {
  await open(page, baseURL!, '/en/shorts');
  const cards = page.getByTestId('all-shorts').getByTestId('video-card');
  await cards.nth(19).scrollIntoViewIfNeeded();
  await expect(cards).toHaveCount(26);
  const card = page.locator('[data-video-id="short-25"]');
  await card.scrollIntoViewIfNeeded();
  const before = (await card.boundingBox())!;
  for (const leave of [() => page.locator('.short-stage').getByRole('button', { name: 'Back', exact: true }).or(page.locator('.short-stage').getByRole('link', { name: 'Back', exact: true })).click(), () => page.goBack()]) {
    await card.click();
    await expect(page).toHaveURL(at('en', 'short-25'));
    await ready(page);
    await leave();
    await expect(page).toHaveURL(/\/en\/shorts$/);
    await expect(cards).toHaveCount(26);
    await expect.poll(async () => Math.abs((await card.boundingBox())!.y - before.y)).toBeLessThanOrEqual(2);
  }
  // Opened anew, the page starts at its top
  await page.goto('/en');
  await page.getByTestId('home-shorts').getByTestId('home-rail-all').click();
  await expect(page).toHaveURL(/\/en\/shorts$/);
  await expect(cards.first()).toBeInViewport();
});

for (const lang of LANGS) test(`${lang}: Back returns to the same place in the row on Home`, async ({ page, baseURL }) => {
  await open(page, baseURL!, `/${lang}`);
  const row = page.getByTestId('home-shorts');
  const card = row.locator('[data-video-id="short-10"]');
  await card.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  const before = (await card.boundingBox())!;
  await card.click();
  await expect(page).toHaveURL(at(lang, 'short-10'));
  await ready(page);
  await page.goBack();
  await expect(row).toBeVisible();
  await expect.poll(async () => { const now = (await card.boundingBox())!; return Math.max(Math.abs(now.x - before.x), Math.abs(now.y - before.y)); }).toBeLessThanOrEqual(2);
});

test('opened from the Shorts button there is no Back; opened anywhere else there is', async ({ page, baseURL }, info) => {
  await open(page, baseURL!, '/en');
  const nav = isPhone(info.project.name) ? page.locator('nav.tabbar') : page.getByTestId('side-nav');
  await nav.getByRole('link', { name: 'Shorts' }).click();
  await expect(page).toHaveURL(at('en', 'short-1'));
  await ready(page);
  await expect(page.getByTestId('short-back')).toHaveCount(0);
  await nav.getByRole('link', { name: 'Home' }).click();
  await expect(page.getByTestId('home-shorts')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('home-shorts').locator('a[href$="/shorts/short-2"]').first().click();
  await expect(page).toHaveURL(at('en', 'short-2'));
  await expect(page.getByTestId('short-back')).toBeVisible();
});

test("a channel's Shorts go on inside the channel first", async ({ page, baseURL }) => {
  await open(page, baseURL!, '/en/shorts/short-9?channel=c9');
  await ready(page);
  await page.keyboard.press('ArrowDown');
  // The public list has short-10 here
  await expect(page).toHaveURL(/\/en\/shorts\/short-12\?channel=c9$/);
  await expect(page.getByTestId('short-stage')).toBeVisible();
});

test('signed in, More has Save as well', async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!, { channel: true });
  await open(page, baseURL!, '/en/shorts/short-1');
  await ready(page);
  await page.getByTestId('watch-more-button').click();
  await page.getByTestId('short-more-save').click();
  const save = page.getByTestId('save-to-playlist-menu');
  await expect(save).toBeVisible();
  const b = (await save.boundingBox())!;
  expect(b.x >= 0 && b.y >= 0 && b.x + b.width <= page.viewportSize()!.width && b.y + b.height <= page.viewportSize()!.height).toBe(true);
});

/** The streams asked for so far; WebKit's own player asks where the page does not see it */
const streams = (page: Page) => page.evaluate(() => [...performance.getEntriesByType('resource').map((entry) => entry.name), (document.querySelector('.short-stage video') as HTMLVideoElement | null)?.currentSrc ?? ''].join(' '));
const path = (page: Page) => new URL(page.url()).pathname;

test('a Short that is gone keeps the player: on, back and try again', async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!, { token: 'gone-short' });
  await open(page, baseURL!, '/en/shorts/short-6');
  await ready(page);
  const frame = () => page.locator('.short-stage :is(.custom-video-player,.short-missing)').first().boundingBox();
  const video = await frame();
  await page.keyboard.press('ArrowDown');
  await expect(page).toHaveURL(at('en', 'short-7'));
  const missing = page.getByTestId('short-missing');
  await expect(missing).toBeVisible();
  // In the video's place, all of it
  expect(await frame()).toEqual(video);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/player-missing-en-${test.info().project.name}.png` });
  await expect(page.getByTestId('short-back')).toBeVisible();
  await page.getByTestId('short-retry').click();
  await expect(missing).toBeVisible();
  await page.keyboard.press('ArrowUp');
  await expect(page).toHaveURL(at('en', 'short-6'));
  await ready(page);
  await page.keyboard.press('ArrowDown');
  await expect(missing).toBeVisible();
  await swipe(page, -200);
  await expect(page).toHaveURL(at('en', 'short-8'));
  await ready(page);
  await expect(missing).toHaveCount(0);
});

test('a list that comes after Back leaves Home alone, and Forward opens the Short again', async ({ page, baseURL }) => {
  await open(page, baseURL!, '/en');
  let answered = 0;
  await page.route(/\/api\/v1\/shorts\?/, async (route) => {
    await new Promise((done) => { setTimeout(done, 4000); });
    await route.continue().catch(() => undefined);
    answered += 1;
  });
  await page.getByTestId('home-shorts').locator('a[href$="/shorts/short-2"]').first().click();
  await ready(page);
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(300);
  await page.goBack();
  await expect(page.getByTestId('home-shorts')).toBeVisible();
  await expect.poll(() => answered, { timeout: 10_000 }).toBeGreaterThan(0);
  await page.waitForTimeout(1500);
  expect(path(page)).toBe('/en');
  await page.goForward();
  await expect(page).toHaveURL(at('en', 'short-2'));
  await ready(page);
  await page.getByTestId('short-back').click();
  await expect(page.getByTestId('home-shorts')).toBeVisible();
});

test('a move inside a playlist stays in the player', async ({ page, baseURL }) => {
  await page.route(/\/api\/playlists\/PL1\/queue/, (route) => {
    const position = Number(/short-(\d+)/.exec(route.request().url())?.[1] ?? 1) - 1;
    const items = [1, 2, 3].map((i) => ({ id: `short-${i}`, index: i - 1, position: i - 1, title: `S${i}`, isShort: true, channelId: 'c7' }));
    return route.fulfill({
      json: { result: { playlist: { id: 'PL1', kind: 'playlist', title: 'P', isPublic: true }, total: 3, exact: true, position, nextPosition: null, offset: 0, items, prevOffset: null, nextOffset: null } },
      headers: { 'access-control-allow-origin': baseURL!, 'access-control-allow-credentials': 'true' },
    });
  });
  await open(page, baseURL!, '/en/shorts/short-1?list=PL1&index=0');
  await ready(page);
  await page.waitForTimeout(1000);
  await page.evaluate(() => {
    const seen = window as unknown as { __normal: boolean };
    seen.__normal = false;
    (document.querySelector('.short-stage video') as HTMLVideoElement & { __kept?: boolean }).__kept = true;
    const look = () => { if (document.querySelector('[data-testid=watch-layout]') || !document.querySelector('.short-stage')) seen.__normal = true; requestAnimationFrame(look); };
    look();
  });
  await page.keyboard.press('ArrowDown');
  await expect(page).toHaveURL(/\/en\/shorts\/short-2\?list=PL1&index=1$/);
  await expect.poll(() => streams(page)).toContain('/shapes/short-2/');
  expect(await page.evaluate(() => [(window as unknown as { __normal: boolean }).__normal, !!(document.querySelector('.short-stage video') as HTMLVideoElement & { __kept?: boolean }).__kept])).toEqual([false, true]);
});

test("the owner's private Short opens in the player from its /video link", async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!, { channel: true });
  await open(page, baseURL!, '/en/video/private-short');
  await expect(page).toHaveURL(at('en', 'private-short'));
  await ready(page);
  await expect(page.getByTestId('watch-layout')).toHaveCount(0);
});

test('Back goes Home when only pages ahead are in the history, and to another site it came from', async ({ context, page, baseURL }) => {
  await open(page, baseURL!, '/en');
  const [tab] = await Promise.all([context.waitForEvent('page'), page.evaluate(() => { window.open('/en/shorts/short-1', '_blank'); })]);
  await mockApi(tab);
  await waitForApp(tab);
  await ready(tab);
  await tab.locator('.short-stage .watch-channel a').filter({ visible: true }).first().click();
  await expect(tab).not.toHaveURL(at('en', 'short-1'));
  await tab.goBack();
  await ready(tab);
  await tab.getByTestId('short-back').click();
  await expect(tab).toHaveURL(/\/en$/);

  await page.route('https://other.example.test/', (route) => route.fulfill({ contentType: 'text/html', body: `<a href="${baseURL}/en/shorts/short-1">Short</a>` }));
  await page.goto('https://other.example.test/');
  await page.getByRole('link').click();
  await ready(page);
  await page.getByTestId('short-back').click();
  await expect(page).toHaveURL('https://other.example.test/');
});

test('the focus starts on play, returns to Comments when they close, and the arrows open More', async ({ page, baseURL }) => {
  await open(page, baseURL!, '/en/shorts/short-1');
  await ready(page);
  await expect(page.locator('.short-stage .vjs-play-control')).toBeFocused();
  const comments = page.getByTestId('video-comments-count');
  await comments.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('short-comments')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(comments).toBeFocused();
  await page.getByTestId('watch-more-button').focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menu').getByRole('menuitem').first()).toBeFocused();
  await page.waitForTimeout(500);
  expect(path(page)).toBe('/en/shorts/short-1');
});

test('each Short has its own stream and starts at its own beginning', async ({ page, baseURL }) => {
  await open(page, baseURL!, '/en/shorts/short-1');
  await ready(page);
  const time = () => page.locator('.short-stage video').first().evaluate((v: HTMLVideoElement) => v.currentTime);
  await expect.poll(time, { timeout: 20_000 }).toBeGreaterThan(3);
  await page.keyboard.press('ArrowDown');
  await expect(page).toHaveURL(at('en', 'short-2'));
  await expect.poll(() => streams(page)).toContain('/shapes/short-2/');
  // Not where the one before was
  await expect.poll(time).toBeLessThan(2.5);
  await page.keyboard.press('ArrowUp');
  await expect(page).toHaveURL(at('en', 'short-1'));
  await expect.poll(time).toBeGreaterThan(0.5);
});

for (const how of ['refused', 'full']) test(`with the browser's storage ${how} it plays, moves and goes back`, async ({ page, baseURL }) => {
  await page.addInitScript((mode) => {
    const fail = () => { throw new DOMException('no', mode === 'full' ? 'QuotaExceededError' : 'SecurityError'); };
    if (mode === 'full') Storage.prototype.setItem = fail;
    else for (const name of ['localStorage', 'sessionStorage']) Object.defineProperty(window, name, { configurable: true, get: fail });
  }, how);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await open(page, baseURL!, '/en');
  await page.getByTestId('home-shorts').locator('a[href$="/shorts/short-2"]').first().click();
  await ready(page);
  await page.keyboard.press('ArrowDown');
  await expect(page).toHaveURL(at('en', 'short-3'));
  await page.getByTestId('short-back').click();
  await expect(page.getByTestId('home-shorts')).toBeVisible();
  expect(errors).toEqual([]);
});
