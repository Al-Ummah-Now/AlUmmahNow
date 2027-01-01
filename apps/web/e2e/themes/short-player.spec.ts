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
    // The channel's name stands alone: its subscriber count is not part of a Short
    await expect(page.getByTestId('watch-subscriber-count')).toHaveCount(1);
    await expect(page.getByTestId('watch-subscriber-count')).toBeHidden();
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

/** Playlist PL1: the Shorts 1, 5 and 9; its answer after `ms`, or refused */
const playlist = (page: Page, origin: string, { ms = 0, status = 200 } = {}) => page.route(/\/api\/playlists\/PL1\/queue/, async (route) => {
  const ids = [1, 5, 9];
  const at = ids.indexOf(Number(/short-(\d+)/.exec(route.request().url())?.[1]));
  const items = ids.map((n, i) => ({ id: `short-${n}`, index: i, position: i, title: `S${n}`, isShort: true, channelId: 'c7' }));
  await new Promise((done) => { setTimeout(done, ms); });
  await route.fulfill({
    status,
    json: { result: { playlist: { id: 'PL1', kind: 'playlist', title: 'P', isPublic: true }, total: 3, exact: true, position: at < 0 ? null : at, nextPosition: null, offset: 0, items, prevOffset: null, nextOffset: null } },
    headers: { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' },
  }).catch(() => undefined);
});

test('a move inside a playlist stays in the player', async ({ page, baseURL }) => {
  await playlist(page, baseURL!);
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
  await expect(page).toHaveURL(/\/en\/shorts\/short-5\?list=PL1&index=1$/);
  await expect.poll(() => streams(page)).toContain('/shapes/short-5/');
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

test('Next pressed before the playlist has answered waits for it', async ({ page, baseURL }) => {
  await playlist(page, baseURL!, { ms: 4000 });
  await open(page, baseURL!, '/en/shorts/short-5?list=PL1&index=1');
  await ready(page);
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(1500);
  expect(path(page)).toBe('/en/shorts/short-5');
  await expect(page).toHaveURL(/\/en\/shorts\/short-9\?list=PL1&index=2$/, { timeout: 10_000 });
});

test('a playlist that cannot be read lets the viewer go on', async ({ page, baseURL }) => {
  await playlist(page, baseURL!, { ms: 2000, status: 500 });
  await open(page, baseURL!, '/en/shorts/short-5?list=PL1&index=1');
  await ready(page);
  await page.keyboard.press('ArrowDown');
  await expect(page).toHaveURL(at('en', 'short-6'), { timeout: 10_000 });
});

test('Back goes Home when the page ahead is another site', async ({ context, page, baseURL }) => {
  await open(page, baseURL!, '/en');
  const [tab] = await Promise.all([context.waitForEvent('page'), page.evaluate(() => { window.open('/en/shorts/short-1', '_blank'); })]);
  await mockApi(tab);
  await tab.route('https://other.example.test/', (route) => route.fulfill({ contentType: 'text/html', body: 'Other' }));
  await waitForApp(tab);
  await ready(tab);
  await tab.evaluate(() => { const a = document.body.appendChild(document.createElement('a')); a.href = 'https://other.example.test/'; a.click(); });
  await expect(tab).toHaveURL('https://other.example.test/');
  await tab.goBack();
  await ready(tab);
  await tab.getByTestId('short-back').click();
  await expect(tab).toHaveURL(/\/en$/, { timeout: 10_000 });
});

for (const knows of [true, false]) test(`a slow site before the player is waited for, where the browser ${knows ? 'knows' : 'does not know'} its pages`, async ({ page, baseURL }) => {
  let ms = 0;
  await page.context().addCookies([consentCookie(baseURL!)]);
  await mockApi(page);
  await page.route('https://slow.example.test/', async (route) => {
    await new Promise((done) => { setTimeout(done, ms); });
    await route.fulfill({ contentType: 'text/html', headers: { 'cache-control': 'no-store' }, body: `<a href="${baseURL}/en/shorts/short-1">Short</a>` });
  });
  if (!knows) await page.addInitScript(() => Object.defineProperty(window, 'navigation', { configurable: true, value: undefined }));
  await page.goto('https://slow.example.test/');
  await page.getByRole('link').click();
  await ready(page);
  ms = 3500;
  const seen: string[] = [];
  page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) seen.push(frame.url()); });
  await page.getByTestId('short-back').click();
  await expect(page).toHaveURL('https://slow.example.test/', { timeout: 15_000 });
  expect(seen).toEqual(['https://slow.example.test/']);
});

/** To the end of the Short that plays */
const finish = async (page: Page) => {
  await page.locator('.short-stage video').first().evaluate((v: HTMLVideoElement) => { v.currentTime = Math.max(0, v.duration - 0.3); return v.play().catch(() => undefined); });
  await expect(page.getByTestId('player-end-screen')).toBeAttached({ timeout: 20_000 });
};

test('a Short that ends under the comments, More or Save waits until they close', async ({ context, page, baseURL }) => {
  test.setTimeout(90_000);
  await signIn(context, baseURL!, { channel: true });
  await open(page, baseURL!, '/en/shorts/short-1');
  await ready(page);
  await page.getByTestId('video-comments-count').click();
  const field = page.getByTestId('short-comments').locator('textarea,[contenteditable=true]').first();
  await field.click();
  await field.pressSequentially('A comment being written');
  await finish(page);
  await page.waitForTimeout(4500);
  expect(path(page)).toBe('/en/shorts/short-1');
  await expect(page.getByTestId('short-comments')).toContainText('A comment being written');
  await expect(page.getByTestId('player-next-ring')).toHaveText('3');
  // Closed: the countdown starts, from its beginning
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('short-comments')).toHaveCount(0);
  await page.waitForTimeout(1000);
  expect(path(page)).toBe('/en/shorts/short-1');
  await expect(page).toHaveURL(at('en', 'short-2'), { timeout: 6000 });

  for (const what of ['menu', 'save']) {
    const from = path(page);
    await ready(page);
    await page.getByTestId('watch-more-button').click();
    if (what === 'save') await page.getByTestId('short-more-save').click();
    await finish(page);
    await page.waitForTimeout(4000);
    expect(path(page), what).toBe(from);
    await page.keyboard.press('Escape');
    await expect.poll(() => path(page), { message: what, timeout: 8000 }).not.toBe(from);
  }
});

/** A point on the end screen's card with the comments over it: on a phone the shade above the sheet where the card reaches it, else the sheet */
const cardUnderComments = async (page: Page, phone: boolean) => {
  const [card, sheet] = [await box(page, '.vjs-fanous-next-card'), await box(page, '[data-testid=short-comments]')];
  const point = phone ? { x: card.x + 66, y: Math.max(sheet.y - 20, card.y + 40) } : { x: (sheet.x + card.x + card.width) / 2, y: card.y + card.height / 2 };
  expect(point.x > card.x && point.x < card.x + card.width && point.y > card.y && point.y < card.y + card.height, 'the point is on the card').toBe(true);
  expect(phone || point.x > sheet.x, 'the sheet covers the point').toBe(true);
  return point;
};

for (const then of ['rests', 'moves'] as const) test(`comments closed with the pointer over the card under them: ${then === 'rests' ? 'the next Short comes' : 'moved there, it waits'}`, async ({ page, baseURL, browserName }, info) => {
  // Where the comments stand beside the video, a narrow window puts them over the card
  if (!isPhone(info.project.name)) await page.setViewportSize({ width: 700, height: 800 });
  await open(page, baseURL!, '/en/shorts/short-1');
  await ready(page);
  await expect.poll(() => page.locator('.short-stage video').first().evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 20_000 }).toBeGreaterThan(0);
  await page.getByTestId('video-comments-count').click();
  await expect(page.getByTestId('comments-section')).toBeVisible();
  await finish(page);
  const point = await cardUnderComments(page, isPhone(info.project.name));
  await page.mouse.move(point.x, point.y);
  // A slow processor: the browser finds the card under the pointer in the same frame that the comments go
  const cdp = browserName === 'chromium' ? await page.context().newCDPSession(page) : null;
  await cdp?.send('Emulation.setCPUThrottlingRate', { rate: 8 });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('short-comments')).toHaveCount(0);
  await expect(page.locator('.vjs-fanous-next-card:hover'), 'the pointer is over the card').toHaveCount(1);
  await cdp?.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  if (then === 'moves') {
    await page.mouse.move(point.x + 4, point.y + 4, { steps: 2 });
    await page.waitForTimeout(4500);
    expect(path(page)).toBe('/en/shorts/short-1');
    await page.mouse.move(2, 2);
  }
  await expect(page).toHaveURL(at('en', 'short-2'), { timeout: 6000 });
});

test('on its side every button of a phone is on the screen and none is over another', async ({ context, page, baseURL }, info) => {
  test.skip(!isPhone(info.project.name), 'a phone');
  await signIn(context, baseURL!, { channel: true });
  await open(page, baseURL!, '/en/shorts/short-1');
  await ready(page);
  for (const lang of LANGS) {
    await page.goto(`/${lang}/shorts/short-1`);
    await ready(page);
    for (const [width, height] of [[844, 390], [844, 340], [800, 304], [667, 331], [640, 360], [568, 320]]) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(150);
      const wrong = await page.evaluate(() => {
        const parts = [...document.querySelectorAll<HTMLElement>('[data-testid=short-back],[data-testid=short-search],.short-actions button,.short-actions a,.short-stage .watch-title,.short-stage .watch-channel,.short-stage .vjs-progress-holder,.short-stage .vjs-play-control')].filter((el) => el.getClientRects().length);
        const named = parts.map((el) => ({ name: el.dataset.testid ?? el.className, box: el.getBoundingClientRect() }));
        const stage = document.querySelector('.short-stage')!.getBoundingClientRect();
        const out: string[] = named.length < 8 ? [`only ${named.length} parts`] : [];
        for (const [i, a] of named.entries()) {
          if (a.box.top < 0 || a.box.left < 0 || a.box.right > stage.right + 1 || a.box.bottom > stage.bottom + 1) out.push(`${a.name} off the screen`);
          for (const b of named.slice(i + 1)) if (a.box.left < b.box.right - 1 && b.box.left < a.box.right - 1 && a.box.top < b.box.bottom - 1 && b.box.top < a.box.bottom - 1) out.push(`${a.name} over ${b.name}`);
        }
        // Like, Comments, Share, More, Search and Back on one line, by their pictures
        const line = [...document.querySelectorAll('.short-actions svg,[data-testid=short-search] svg,[data-testid=short-back] svg')].map((el) => el.getBoundingClientRect()).filter((box) => box.width);
        const middles = line.map((box) => box.top + box.height / 2);
        if (line.length !== 6 || Math.max(...middles) - Math.min(...middles) > 1) out.push(`not on one line: ${middles.join(', ')}`);
        return out;
      });
      expect.soft(wrong, `${lang} ${width}x${height}`).toEqual([]);
      if (SHOTS && (width === 844 && height === 390 || width === 568)) await page.screenshot({ path: `${SHOTS}/player-side-${lang}-${width}x${height}-${info.project.name}.png` });
    }
  }
});

test('Save takes the focus, keeps it, and gives it back to More', async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!, { channel: true });
  await open(page, baseURL!, '/en/shorts/short-1');
  await ready(page);
  await page.getByTestId('watch-more-button').focus();
  await page.keyboard.press('Enter');
  await page.getByTestId('short-more-save').focus();
  await page.keyboard.press('Enter');
  const save = page.getByTestId('save-to-playlist-menu');
  await expect(save).toBeVisible();
  // Safari's Tab passes buttons by, and is on the page itself between the last field and the first; never on what is behind
  const inside = () => save.evaluate((el) => el.contains(document.activeElement));
  const behind = () => save.evaluate((el) => document.activeElement !== document.body && !el.contains(document.activeElement));
  await expect.poll(inside).toBe(true);
  for (const key of [...Array(14).fill('Tab'), ...Array(3).fill('Shift+Tab')]) {
    await page.keyboard.press(key);
    expect(await behind(), key).toBe(false);
  }
  await page.keyboard.press('Escape');
  await expect(save).toHaveCount(0);
  await expect(page.getByTestId('watch-more-button')).toBeFocused();
});

test('a Short still being processed says so in the video\'s place', async ({ page, baseURL }) => {
  for (const lang of LANGS) {
    await open(page, baseURL!, `/${lang}/shorts/short-1`);
    await ready(page);
    const video = await box(page, '.short-stage .custom-video-player');
    await page.goto(`/${lang}/shorts/processing-short`);
    const state = page.getByTestId('video-processing-state');
    await expect(state).toBeVisible();
    expect(await state.boundingBox()).toEqual(video);
    // As dark as the video's place, so that Back and Search are seen on it
    expect(await state.evaluate((el) => [getComputedStyle(el).backgroundColor, getComputedStyle(el.lastElementChild!).backgroundColor])).toEqual(['rgb(0, 0, 0)', 'rgba(0, 0, 0, 0)']);
    // In the middle, and clear of the title and the buttons, also on a phone on its side
    const upright = page.viewportSize()!;
    for (const size of isPhone(test.info().project.name) ? [{ width: 844, height: 390 }, { width: 568, height: 320 }, upright] : [upright]) {
      await page.setViewportSize(size);
      const seen = await page.evaluate(() => {
        const at = (el: Element) => el.getBoundingClientRect();
        const block = document.querySelector('[data-testid=video-processing-state]')!;
        const lines = [...block.querySelectorAll('svg,h2,p')].map(at);
        const [top, bottom, left, right] = [Math.min(...lines.map((b) => b.top)), Math.max(...lines.map((b) => b.bottom)), Math.min(...lines.map((b) => b.left)), Math.max(...lines.map((b) => b.right))];
        const over = [...document.querySelectorAll('[data-testid=short-back],[data-testid=short-search],.short-actions button,.short-stage .watch-title,.short-stage .watch-channel')]
          .filter((el) => el.getClientRects().length).filter((el) => { const b = at(el); return b.left < right && left < b.right && b.top < bottom && top < b.bottom; }).map((el) => el.className);
        return { over, off: Math.abs((top + bottom) / 2 - (at(block).top + at(block).bottom) / 2) };
      });
      expect(seen.over, JSON.stringify(size)).toEqual([]);
      expect(seen.off, JSON.stringify(size)).toBeLessThanOrEqual(2);
    }
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/player-processing-${lang}-${test.info().project.name}.png` });
  }
});

test("after a channel's last Short the address no longer names the channel, and does again on the way back", async ({ page, baseURL }) => {
  // The channel's last one
  await open(page, baseURL!, '/en/shorts/short-24?channel=c9');
  await ready(page);
  await page.keyboard.press('ArrowDown');
  await expect(page).toHaveURL(/\/en\/shorts\/short-1$/);
  await ready(page);
  await page.keyboard.press('ArrowUp');
  await expect(page).toHaveURL(/\/en\/shorts\/short-24\?channel=c9$/);
});
