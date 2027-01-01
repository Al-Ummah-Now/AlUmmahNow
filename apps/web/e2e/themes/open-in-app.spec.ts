import { AxeBuilder } from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { PRODUCTION_URL } from '../../playwright.themes.config';
import { consentCookie } from '../test-utils/consent';
import { applyTheme, LANGS, localGet, mockApi, MODES, THEMES, waitForApp } from './harness';

/**
 * The "Open in app" bar for Android phones (wiki AUN-APP-UPDATES §14.2), on the build as production serves it.
 * OPEN_IN_APP_SHOTS=<folder> keeps pictures.
 */
const SHOTS = process.env.OPEN_IN_APP_SHOTS;
const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Mobile Safari/537.36';
const OTHERS = {
  'an Android tablet': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36',
  'a computer': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36',
  'an iPhone': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1',
  'a TV': 'Mozilla/5.0 (Linux; Android 12; BRAVIA 4K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
};
const PAGES = { video: '/video/shape-wide', short: '/shorts/short-1', live: '/live/app-live', list: '/playlist/app-list', post: '/post/app-post', channel: '/@noor-plain' } as const;
type Kind = keyof typeof PAGES;
const KINDS = Object.keys(PAGES) as Kind[];
const BAR = '[data-testid=open-in-app]';
const intent = (path: string, lang: string) =>
  `intent://videos.alummahnow.net/${lang}${path}#Intent;scheme=https;package=net.alummahnow.app;S.browser_fallback_url=${encodeURIComponent(`https://play.google.com/store/apps/details?id=net.alummahnow.app&hl=${lang}`)};end`;

// The mock server's streams are at an address the site's policy does not allow
test.use({ userAgent: ANDROID, bypassCSP: true, baseURL: PRODUCTION_URL });
test.beforeEach(({}, info) => { test.skip(info.project.name !== 'phone', 'Android phones only'); });

/** `consent`: the privacy message is answered already */
async function open(page: Page, path: string, { consent = true }: { consent?: boolean } = {}) {
  if (consent) await page.context().addCookies([consentCookie(PRODUCTION_URL)]);
  await mockApi(page);
  await page.goto(path);
  await waitForApp(page);
}
/** The page itself, not its placeholder */
const loaded: Record<Kind, string> = {
  video: '#video-player .custom-video-player', short: '.short-stage .custom-video-player', live: '[data-testid=live-watch]', list: 'h1', post: '[data-testid=post-permalink]', channel: '[role=tablist]',
};
const ready = (page: Page, kind: Kind) => expect(page.locator(loaded[kind]).first()).toBeVisible({ timeout: 30_000 });
const box = async (page: Page, selector: string) => (await page.locator(selector).filter({ visible: true }).first().boundingBox())!;
/** Where a press on the button leads, without leaving */
const pressed = (page: Page) => page.evaluate(() => new Promise<string>((done) => {
  const link = document.querySelector<HTMLAnchorElement>('[data-testid=open-in-app-link]')!;
  window.addEventListener('click', (e) => { e.preventDefault(); done(link.href); }, { once: true });
  link.click();
}));

for (const lang of LANGS) {
  test(`${lang}: in the first HTML of every page the app opens, once, and never elsewhere`, async ({ request, baseURL }) => {
    const html = async (path: string, ua = ANDROID, cookie = '') => {
      const answer = await localGet(request, path, { headers: { 'user-agent': ua, ...(cookie && { cookie }) } });
      return { body: await answer.text(), cache: answer.headers()['cache-control'] ?? '' };
    };
    const shown = (body: string) => body.split('data-testid="open-in-app"').length - 1;
    for (const kind of KINDS) {
      const { body, cache } = await html(`${baseURL}/${lang}${PAGES[kind]}`);
      expect(shown(body), kind).toBe(1);
      expect(body, kind).toContain(`href="${intent(PAGES[kind], lang).replaceAll('&', '&amp;')}"`);
      expect(cache, `${kind}: never kept for another device`).toMatch(/no-store|private/);
      expect(shown((await html(`${baseURL}/${lang}${PAGES[kind]}`, ANDROID, 'aun_open_in_app=closed')).body), `${kind} closed`).toBe(0);
      for (const [who, ua] of Object.entries(OTHERS)) expect(shown((await html(`${baseURL}/${lang}${PAGES[kind]}`, ua)).body), `${kind} on ${who}`).toBe(0);
    }
    // A start time in the address; other pages; a player on another site; not production
    expect((await html(`${baseURL}/${lang}/video/shape-wide?t=1m5s&list=app-list`)).body).toContain(intent('/video/shape-wide?t=65', lang).split('#')[0]);
    for (const path of [`/${lang}`, `/${lang}/explore`, '/embed/shape-wide']) expect(shown((await html(baseURL + path)).body), path).toBe(0);
    expect(shown((await html(`http://localhost:${process.env.THEMES_PORT || 3157}/${lang}${PAGES.video}`)).body), 'not production').toBe(0);
  });

  for (const kind of KINDS) {
    test(`${lang} ${kind}: the bar has its place from the first paint, covers nothing and can be closed`, async ({ page }) => {
      const problems: string[] = [];
      page.on('console', (m) => { if (/hydrat|did not match/i.test(m.text())) problems.push(m.text()); });
      page.on('pageerror', (e) => { if (/hydrat|Minified React error #(418|423|425)/i.test(e.message)) problems.push(e.message); });
      // Where the bar has been in every frame; on a channel from the end of the header above it, whose name settles on one line late
      await page.addInitScript(([sel, channel]) => {
        const seen: number[] = [];
        (window as unknown as { __bar: number[] }).__bar = seen;
        const look = () => {
          const el = [...document.querySelectorAll(sel)].find((e) => e.getBoundingClientRect().height > 0);
          if (el) { const y = Math.round(el.getBoundingClientRect().top + window.scrollY - (channel ? el.previousElementSibling!.getBoundingClientRect().bottom + window.scrollY : 0)); if (seen.at(-1) !== y) seen.push(y); }
          requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      }, [BAR, kind === 'channel'] as const);
      await open(page, `/${lang}${PAGES[kind]}`);
      await ready(page, kind);
      await page.waitForTimeout(1_000);
      const bar = page.locator(BAR).filter({ visible: true });
      await expect(bar).toHaveCount(1);
      const places = await page.evaluate(() => (window as unknown as { __bar: number[] }).__bar);
      expect(Math.max(...places) - Math.min(...places), `the bar was at ${places}`).toBeLessThanOrEqual(1);
      expect(problems).toEqual([]);
      await expect(page.getByTestId('open-in-app-link')).toHaveAttribute('href', intent(PAGES[kind], lang));
      if (SHOTS) {
        for (const mode of MODES) {
          await applyTheme(page, 'fawanees', mode);
          await page.screenshot({ path: `${SHOTS}/${kind}-${lang}-${mode}.png`, animations: 'disabled' });
        }
      }

      for (const [width, height] of [[320, 640], [360, 740], [412, 840]]) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(200);
        const at = `${width}px`;
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${at}: sideways`).toBe(true);
        const card = await box(page, `${BAR} .oia-bar`);
        for (const id of ['open-in-app-link', 'open-in-app-close']) {
          const b = await box(page, `[data-testid=${id}]`);
          expect(Math.min(b.width, b.height), `${at}: ${id}`).toBeGreaterThanOrEqual(44);
          expect(b.x >= card.x - 0.5 && b.x + b.width <= card.x + card.width + 0.5 && b.y + b.height <= card.y + card.height + 0.5, `${at}: ${id} is inside`).toBe(true);
        }
        if (kind === 'video' || kind === 'short') {
          const player = await box(page, loaded[kind]);
          expect(player.y + player.height, `${at}: the player ends above it`).toBeLessThanOrEqual(card.y + 1);
        }
        if (kind === 'short') expect(card.y + card.height, `${at}: the tab bar is under it`).toBeLessThanOrEqual((await box(page, 'nav.tabbar')).y + 1);
      }

      await page.getByTestId('open-in-app-close').click();
      await expect(page.locator(BAR)).toHaveCount(0);
      const closed = (await page.context().cookies()).find((c) => c.name === 'aun_open_in_app')!;
      expect(Math.round((closed.expires * 1000 - Date.now()) / 86_400_000)).toBe(90);
      if (kind === 'short') {
        const [stage, tabs] = [await box(page, '.short-stage'), await box(page, 'nav.tabbar')];
        expect(Math.abs(stage.y + stage.height - tabs.y), 'the Short takes the room back').toBeLessThanOrEqual(1);
      }
      await page.reload();
      await ready(page, kind);
      await expect(page.locator(BAR)).toHaveCount(0);
    });
  }

  test(`${lang}: every theme and colour mode reads well, and with text at 200%`, async ({ page }) => {
    await open(page, `/${lang}${PAGES.video}`);
    await ready(page, 'video');
    // The line under the buttons too
    await pressed(page);
    await expect(page.getByTestId('open-in-app-store')).toBeVisible();
    for (const theme of THEMES) {
      for (const mode of MODES) {
        await applyTheme(page, theme, mode);
        const { violations } = await new AxeBuilder({ page }).include(BAR).analyze();
        expect(violations.map((v) => `${v.id}: ${v.nodes[0]?.failureSummary}`), `${theme} ${mode}`).toEqual([]);
      }
    }
    // Phones have fonts of their own, wider than this computer's: nothing leaves the bar with wider letters either
    // (30% larger ones: spacing them out does nothing to Arabic)
    await page.addStyleTag({ content: '.wide-font .oia-bar :is(strong,span,a,p){font-size:1.14rem!important}' });
    for (const wide of [false, true]) {
      for (const size of ['100%', '200%']) {
        for (const width of [320, 360, 412]) {
          await page.setViewportSize({ width, height: 740 });
          await page.evaluate(([w, s]) => { document.documentElement.classList.toggle('wide-font', w === 'wide'); document.documentElement.style.fontSize = s; }, [wide ? 'wide' : '', size] as const);
          const outside = await page.locator(`${BAR} .oia-bar`).evaluate((bar) => {
            const b = bar.getBoundingClientRect();
            return [...bar.querySelectorAll<HTMLElement>('a,button,.oia-name,.oia-app,.oia-missed')].filter((el) => {
              if (getComputedStyle(el).position === 'absolute') return false; // the name, for screen readers only
              const r = el.getBoundingClientRect();
              return r.left < b.left - 0.5 || r.right > b.right + 0.5 || r.bottom > b.bottom + 0.5 || el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline';
            }).map((el) => `${el.dataset.testid ?? el.className} ${Math.round(el.getBoundingClientRect().left - b.left)}..${Math.round(el.getBoundingClientRect().right - b.left)} of ${Math.round(b.width)}`);
          });
          expect.soft(outside, `outside the bar: ${width}px, text at ${size}${wide ? ', a wide font' : ''}`).toEqual([]);
          if (SHOTS && size === '200%') await page.locator(BAR).screenshot({ path: `${SHOTS}/large-text-${lang}-${width}${wide ? '-wide' : ''}.png` });
        }
      }
    }
  });

  test(`${lang}: the privacy message and the bar are never in each other's way`, async ({ page }) => {
    for (const kind of ['video', 'short'] as const) {
      await open(page, `/${lang}${PAGES[kind]}`, { consent: false });
      await ready(page, kind);
      const message = page.getByTestId('consent-banner');
      await expect(message).toBeVisible();
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/privacy-${kind}-${lang}.png`, animations: 'disabled' });
      const bar = page.locator(BAR);
      if (kind === 'short') await expect(bar).toBeHidden();
      else {
        const [b, m] = [await box(page, BAR), (await message.locator('> *').first().boundingBox())!];
        expect(b.y + b.height <= m.y || b.y >= m.y + m.height, 'apart').toBe(true);
      }
      await message.getByRole('button').last().click();
      await expect(message).toBeHidden();
      await expect(bar.filter({ visible: true })).toHaveCount(1);
      await page.context().clearCookies();
    }
  });
}

test('a video goes on in the app from its second and stops here; a Short starts at its beginning', async ({ page }) => {
  for (const kind of ['video', 'short'] as const) {
    await open(page, `/en${PAGES[kind]}`);
    await ready(page, kind);
    const video = page.locator(`${loaded[kind]} video`).first();
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 30_000 }).toBeGreaterThan(0);
    await video.evaluate(async (v: HTMLVideoElement) => { v.muted = true; await v.play(); v.currentTime = 3.2; });
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(3);
    const href = await pressed(page);
    expect(href).toMatch(kind === 'video' ? /\/video\/shape-wide\?t=[345]#Intent/ : /\/shorts\/short-1#Intent/);
    expect(await video.evaluate((v: HTMLVideoElement) => v.paused), kind).toBe(true);
  }
});

test('a press that leads nowhere offers Google Play in the bar; one that opened something does not', async ({ page }) => {
  await open(page, `/en${PAGES.list}`);
  await pressed(page);
  await expect(page.getByTestId('open-in-app-store')).toHaveAttribute('href', 'https://play.google.com/store/apps/details?id=net.alummahnow.app&hl=en');
  if (SHOTS) await page.locator(BAR).screenshot({ path: `${SHOTS}/did-not-open-en.png` });
  await page.reload();
  await waitForApp(page);
  await pressed(page);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(2_000);
  await expect(page.getByTestId('open-in-app-store')).toHaveCount(0);
});

test('a tab our own app opened shows no bar', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(document, 'referrer', { get: () => 'android-app://net.alummahnow.app/' }));
  await open(page, `/en${PAGES.video}`);
  await ready(page, 'video');
  await expect(page.locator(BAR).filter({ visible: true })).toHaveCount(0);
});

test('a phone on its side: a Short keeps the whole height', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 360 });
  await open(page, `/en${PAGES.short}`);
  await ready(page, 'short');
  await expect(page.locator(BAR).filter({ visible: true })).toHaveCount(0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/short-en-side.png`, animations: 'disabled' });
});
