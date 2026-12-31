import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { LANGS, mockApi, signIn, waitForApp } from './harness';

/**
 * A video's frame has its final shape in the page the server sends, before any script runs: a vertical one was drawn 16:9 high and
 * grew to three times that, pushing what is under it down (#1208). Followed in every frame from the first paint on.
 */
const FIXTURES = path.join(__dirname, 'fixtures/shapes');
const FRAMES = '.wsk-player, .custom-video-player, .embed-box';
const PLACES = {
  watch: (lang: string, shape: string) => `/${lang}/video/shape-${shape}`,
  shorts: (lang: string, shape: string) => `/${lang}/shorts/shape-${shape}`,
  embed: (lang: string, shape: string) => `/embed/v/shape-${shape}?lang=${lang}`,
  'studio-edit': (lang: string, shape: string) => `/${lang}/studio/c1/content/videos/shape-${shape}/edit`,
};
/** A low window; phones with the browser's own bars, where a vertical video is narrower than the page, a short one, and turned sideways */
const VIEWPORTS = {
  desktop: [{ width: 1440, height: 900 }, { width: 1280, height: 680 }],
  phone: [{ width: 390, height: 844 }, { width: 390, height: 664 }, { width: 360, height: 640 }, { width: 844, height: 390 }],
};

const firstFrame = (selector: string) => {
  const item = [...document.querySelectorAll(selector)].find((el) => el.getClientRects().length);
  if (!item) return null;
  const { width, height } = item.getBoundingClientRect();
  return [Math.round(width), Math.round(height)];
};

/** Every size the frame has had */
const record = (first: typeof firstFrame, selector: string) => {
  const seen: number[][] = [];
  (window as unknown as { __seen: number[][] }).__seen = seen;
  const next = () => {
    const now = first(selector);
    const last = seen.at(-1);
    if (now && (!last || Math.abs(now[0] - last[0]) > 1 || Math.abs(now[1] - last[1]) > 1)) seen.push(now);
    requestAnimationFrame(next);
  };
  requestAnimationFrame(next);
};

/** The mock API's videos point here for their playlist and segments */
async function answerMedia(page: Page, origin: string) {
  const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'range' };
  await page.route(/\/shapes\//, (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const file = path.join(FIXTURES, new URL(route.request().url()).pathname.replace('/shapes/', ''));
    return route.fulfill({ headers: { ...headers, 'content-type': file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4' }, body: fs.readFileSync(file) });
  });
}

for (const [name, url] of Object.entries(PLACES)) {
  for (const lang of LANGS) {
    test(`a video's frame has its shape from the start: ${name}, ${lang}`, async ({ browser, context, page, baseURL }, info) => {
      test.setTimeout(300_000);
      const user = { channel: true, token: 'c1-credits' };
      await signIn(context, baseURL!, user);
      await mockApi(page);
      await answerMedia(page, baseURL!);
      await page.addInitScript({ content: `(${record})(${firstFrame}, ${JSON.stringify(FRAMES)})` });

      const { viewport: _own, ...device } = info.project.use;
      const still: BrowserContext = await browser.newContext({ ...device, baseURL, javaScriptEnabled: false });
      await signIn(still, baseURL!, user);
      const plain = await still.newPage();
      const wrong: string[] = [];
      try {
        for (const viewport of VIEWPORTS[info.project.name.startsWith('phone') ? 'phone' : 'desktop']) {
          for (const shape of name === 'shorts' ? ['tall', 'near'] : ['tall', 'near', 'wide']) {
            await page.setViewportSize(viewport);
            await page.goto(url(lang, shape), { timeout: 90_000 });
            if (name !== 'embed') {
              await waitForApp(page);
              await expect.poll(() => page.locator('.custom-video-player video').first().evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 30_000 }).toBeGreaterThan(0);
            }
            await page.waitForTimeout(800);
            const seen = await page.evaluate(() => (window as unknown as { __seen: number[][] }).__seen);
            await plain.setViewportSize(viewport);
            await plain.goto(url(lang, shape), { timeout: 90_000 });
            const sent = await plain.evaluate(firstFrame, FRAMES);
            const at = `${name} ${lang} ${shape} ${viewport.width}x${viewport.height}: sent ${sent?.join('x')}, then ${seen.map((s) => s.join('x')).join(' > ')}`;
            const end = seen.at(-1)!;
            if (seen.length !== 1 || !sent || Math.abs(sent[0] - end[0]) > 1 || Math.abs(sent[1] - end[1]) > 1) wrong.push(at);
          }
        }
      } finally {
        await still.close();
      }
      expect(wrong).toEqual([]);
    });
  }
}

/** The page comes in parts: on a slow line it is drawn before the side column's part is there, and the player was full width until then */
for (const lang of LANGS) {
  test(`a video's frame has its width before the side column is there, ${lang}`, async ({ browser, baseURL }, info) => {
    test.skip(info.project.name.startsWith('phone'), 'The side column is on wide screens only');
    const { viewport: _own, ...device } = info.project.use;
    const context = await browser.newContext({ ...device, baseURL, javaScriptEnabled: false });
    try {
      await signIn(context, baseURL!, { channel: true, token: 'c1-credits' });
      const page = await context.newPage();
      for (const viewport of [...VIEWPORTS.desktop, { width: 1024, height: 768 }, { width: 1920, height: 1080 }]) {
        await page.setViewportSize(viewport);
        await page.goto(PLACES.watch(lang, 'wide'), { timeout: 90_000 });
        const side = page.getByTestId('watch-secondary');
        await expect(side).toBeVisible();
        const whole = await page.evaluate(firstFrame, FRAMES);
        await side.evaluate((el) => el.remove());
        expect.soft(await page.evaluate(firstFrame, FRAMES), `${viewport.width}x${viewport.height}`).toEqual(whole);
      }
    } finally {
      await context.close();
    }
  });
}

/**
 * What the frame's shape must not touch: full screen fills the screen, the small floating player and the one pinned on a phone
 * keep their own size while the frame keeps its place in the page, and a phone turned sideways gets the frame it would have started with.
 */
for (const shape of ['tall', 'near']) {
  test(`a vertical video in full screen, theatre, floating and turned sideways: ${shape}`, async ({ context, page, baseURL }, info) => {
    test.setTimeout(180_000);
    const phone = info.project.name.startsWith('phone');
    const at = (what: string) => `${info.project.name} ${shape} ${what}`;
    await signIn(context, baseURL!, { channel: true, token: 'c1-credits' });
    await mockApi(page);
    await answerMedia(page, baseURL!);
    const frame = page.locator('.custom-video-player').first();
    const player = page.locator('.custom-video-player .video-js').first();
    const size = async (item = frame) => item.evaluate((el) => { const { width, height } = el.getBoundingClientRect(); return [Math.round(width), Math.round(height)]; });
    const open = async (viewport: { width: number; height: number }) => {
      await page.setViewportSize(viewport);
      await page.goto(PLACES.watch('en', shape), { timeout: 90_000 });
      await waitForApp(page);
      const video = page.locator('.custom-video-player video').first();
      await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 30_000 }).toBeGreaterThan(0);
      await video.evaluate((v: HTMLVideoElement) => { v.muted = true; v.loop = true; return v.play(); });
    };
    const upright = VIEWPORTS[phone ? 'phone' : 'desktop'][0];
    await open(upright);
    const inPage = await size();

    // Scrolled away: floating on a wide screen, pinned to the top on a phone
    await page.evaluate(() => {
      document.body.style.minHeight = '4000px';
      window.scrollTo({ top: 1400, behavior: 'instant' as ScrollBehavior });
    });
    await expect(page.locator(`.custom-video-player[${phone ? 'data-pinned' : 'data-mini'}]`)).toHaveCount(1);
    await page.waitForTimeout(400);
    const away = await size(player);
    expect.soft(await size(), at('the frame keeps its place in the page')).toEqual(inPage);
    if (!phone) {
      expect.soft(away[0] / away[1], at('the floating player is vertical')).toBeCloseTo(9 / 16, 1);
      expect.soft(away[0], at('the floating player is small')).toBeLessThanOrEqual(216);
    } else expect.soft(away[1], at('the pinned player leaves room')).toBeLessThanOrEqual(Math.ceil(upright.height * 0.45) + 1);
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior }));
    await expect(page.locator('.custom-video-player:is([data-pinned], [data-mini])')).toHaveCount(0);

    // Full screen (an iPhone hands it to its own player)
    if (info.project.name !== 'phone-webkit') {
      await page.locator('.custom-video-player .vjs-fullscreen-control').first().evaluate((b: HTMLElement) => b.click());
      await expect(page.locator('.video-js.vjs-fullscreen')).toHaveCount(1);
      await page.waitForTimeout(400);
      const full = await size(player);
      expect.soft(full, at('full screen fills the screen')).toEqual(await page.evaluate(() => [window.innerWidth, window.innerHeight]));
      await page.evaluate(() => document.exitFullscreen());
      await expect(page.locator('.video-js.vjs-fullscreen')).toHaveCount(0);
      await expect.poll(() => size(), { message: at('back from full screen') }).toEqual(inPage);
    }

    // Theatre (T): the layout beside it changes, the vertical frame does not grow past the screen
    if (!phone) {
      await page.locator('.custom-video-player .video-js').first().focus();
      await page.keyboard.press('t');
      await expect(page.locator('[data-testid=watch-layout][data-theatre]')).toHaveCount(1);
      await page.waitForTimeout(600);
      const theatre = await size();
      expect.soft(theatre[0] / theatre[1], at('theatre keeps the shape')).toBeCloseTo(inPage[0] / inPage[1], 1);
      await page.keyboard.press('t');
      await expect(page.locator('[data-testid=watch-layout][data-theatre]')).toHaveCount(0);
      await expect.poll(() => size(), { message: at('back from theatre') }).toEqual(inPage);
    }

    // Turned sideways: the same frame as a page opened that way
    if (phone) {
      const sideways = { width: upright.height, height: upright.width };
      await page.setViewportSize(sideways);
      await page.waitForTimeout(600);
      const turned = await size();
      await page.setViewportSize(upright);
      await expect.poll(() => size(), { message: at('upright again') }).toEqual(inPage);
      await open(sideways);
      expect.soft(turned, at('turned sideways')).toEqual(await size());
      expect.soft(turned[1], at('it fits the screen')).toBeLessThanOrEqual(sideways.height);
    }
  });
}
