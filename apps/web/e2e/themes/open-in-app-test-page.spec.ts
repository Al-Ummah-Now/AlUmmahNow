import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { PRODUCTION_URL } from '../../playwright.themes.config';
import { consentCookie } from '../test-utils/consent';
import { LANGS, localGet, mockApi, waitForApp } from './harness';

/** The QA page to try the "Open in app" bar on a real phone (src/app/[locale]/dev/open-in-app). OPEN_IN_APP_SHOTS=<folder> keeps pictures. */
const SHOTS = process.env.OPEN_IN_APP_SHOTS;
const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Mobile Safari/537.36';
const LIVE = 'https://videos.alummahnow.net';
// Made up: only their form matters here
const PATHS = { video: '/video/v1', short: '/shorts/s1', live: '/live/l1', playlist: '/playlist/p1', post: '/post/x1', channel: '/@noor' };
const KINDS = Object.keys(PATHS) as (keyof typeof PATHS)[];
const address = (lang: string) => `/${lang}/dev/open-in-app`;

test.use({ userAgent: ANDROID });
test.beforeEach(({}, info) => { test.skip(info.project.name !== 'phone', 'for Android phones'); });

for (const lang of LANGS) {
  test(`${lang}: pasted links of the live site each get the site's own bar`, async ({ page, context, baseURL }) => {
    await context.addCookies([consentCookie(baseURL!)]);
    await mockApi(page);
    await page.goto(address(lang));
    await waitForApp(page);
    await expect(page.getByTestId('open-in-app')).toHaveCount(0);
    for (const kind of KINDS) await page.locator(`#${kind}`).fill(`${LIVE}/en${PATHS[kind]}`);
    await page.locator('[name=t]').fill('60');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/test-page-steps-${lang}.png`, fullPage: true });
    await page.locator('form:has(#video) [type=submit]').click();
    await expect(page.getByTestId('open-in-app')).toHaveCount(KINDS.length);
    await waitForApp(page);
    for (const kind of KINDS) {
      await expect(page.getByTestId(`row-${kind}`).getByTestId('open-in-app-link')).toHaveAttribute('href',
        `intent://videos.alummahnow.net/${lang}${PATHS[kind]}${kind === 'video' ? '?t=60' : ''}#Intent;scheme=https;package=net.alummahnow.app;S.browser_fallback_url=${encodeURIComponent(`https://play.google.com/store/apps/details?id=net.alummahnow.app&hl=${lang}`)};end`);
      await expect(page.locator(`#${kind}`)).toHaveValue(`${LIVE}/en${PATHS[kind]}`);
    }
    for (const width of [320, 412]) {
      await page.setViewportSize({ width, height: 840 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px: sideways`).toBe(true);
    }
    // Six bars with one name: on this page only
    expect((await new AxeBuilder({ page }).include('form:has(#video)').disableRules('landmark-unique').analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`)).toEqual([]);

    // A press that leads nowhere says so in its own row; Close takes one bar away, and a reload brings it back
    const post = page.getByTestId('row-post');
    await post.getByTestId('open-in-app-link').evaluate((a) => a.addEventListener('click', (e) => e.preventDefault()));
    await post.getByTestId('open-in-app-link').click();
    await expect(page.getByTestId('open-in-app-store')).toHaveCount(1);
    await expect(post.getByTestId('open-in-app-store')).toBeVisible();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/test-page-bars-${lang}.png`, fullPage: true });
    await post.getByTestId('open-in-app-close').click();
    await expect(page.getByTestId('open-in-app')).toHaveCount(KINDS.length - 1);
    await page.reload();
    await expect(page.getByTestId('open-in-app')).toHaveCount(KINDS.length);
  });

  test(`${lang}: another site's link gets no bar and a reason, and production has no such page`, async ({ request, baseURL }) => {
    const get = (url: string, ua = ANDROID) => localGet(request, url, { headers: { 'user-agent': ua } });
    const wrong = await (await get(`${baseURL}${address(lang)}?video=${encodeURIComponent('https://videos.example.test/en/video/v1')}`)).text();
    expect(wrong).toContain('id="video-why"');
    expect(wrong).not.toContain('data-testid="open-in-app"');
    const filled = `${address(lang)}?video=${encodeURIComponent(`${LIVE}/en/video/v1`)}`;
    const computer = await (await get(baseURL + filled, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36')).text();
    expect(computer).toContain('data-testid="not-a-phone"');
    expect(computer).not.toContain('data-testid="open-in-app"');

    const here = await get(baseURL + filled);
    expect(here.status()).toBe(200);
    expect(here.headers()['x-robots-tag']).toContain('noindex');
    const production = await get(PRODUCTION_URL + filled);
    expect(production.status()).toBe(404);
    expect(await production.text()).not.toContain('data-testid="row-video"');
    for (const path of [`/${lang}`, '/sitemaps/static.xml']) expect(await (await get(baseURL + path)).text(), path).not.toContain('dev/open-in-app');
  });
}
