import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { LANGS, applyTheme, mockApi, signIn } from './harness';

/**
 * Every player fits the screen with its controls, whatever the video's shape: vertical, square or wide, on a laptop,
 * a small laptop and a phone, English and Arabic. The picture keeps its shape and the page does not move when the
 * real size arrives. The live API and the media are answered here. SHOTS_DIR keeps the pictures of the vertical one.
 */
const SHOTS = process.env.SHOTS_DIR;
const FIXTURES = path.join(__dirname, 'fixtures/shapes');
const SHAPES = { tall: 9 / 16, square: 1, wide: 16 / 9 } as const;
type Shape = keyof typeof SHAPES;
const VIEWPORTS = { desktop: [{ width: 1440, height: 900 }, { width: 1280, height: 720 }], /** The second one: the same phone with the browser's own bars */ phone: [{ width: 390, height: 844 }, { width: 390, height: 664 }] } as const;
const API = `http://127.0.0.1:${process.env.MOCK_API_PORT || 3158}`;
const AT = '2030-01-04T12:00:00.000Z';
const TITLE = { en: 'Evening gathering', ar: 'لقاء المساء' } as const;

/** Where a player is. `top`: it shows whole as the page opens; elsewhere once it is scrolled to. `fitted`: its frame takes the video's shape. */
const PLACES = {
  live: { path: (s: Shape) => `/live/live-${s}`, frame: '[data-testid=live-watch-player]', below: '[data-testid=live-watch-title]', top: true, fitted: true },
  recording: { path: (s: Shape) => `/live/ended-${s}`, frame: '[data-testid=live-watch-recording]', below: '[data-testid=live-watch-title]', top: true, fitted: true },
  premiere: { path: (s: Shape) => `/live/premiere-${s}`, frame: '.custom-video-player', below: null, top: true },
  watch: { path: (s: Shape) => `/video/shape-${s}`, frame: '.custom-video-player', below: null, top: true },
  embed: { path: (s: Shape) => `/embed/v/shape-${s}`, frame: '.custom-video-player', below: null, top: true },
  'studio-live': { path: (s: Shape) => `/studio/c1/content/live/live-${s}`, frame: '[data-testid=studio-golive-preview]', below: '[data-testid=studio-golive-encoder]', top: true, fitted: true },
  'studio-edit': { path: (s: Shape) => `/studio/c1/content/videos/shape-${s}/edit`, frame: '[data-testid=video-edit-preview] .custom-video-player', below: null, top: false },
} as const;

async function answer(page: Page, origin: string, lang: 'en' | 'ar') {
  const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'authorization, channelid, content-type, x-channel-id, range', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
  await page.route('**/api/auth/token', (route) => route.fulfill({ json: { accessToken: 'c1-premieres', channelId: 'c1' } }));
  await page.route('**/api/session/cookie-size', (route) => route.fulfill({ status: 204 }));
  await page.route(`${API}/shapes/**`, (route) => {
    const file = path.join(FIXTURES, new URL(route.request().url()).pathname.replace('/shapes/', ''));
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (!file.endsWith('.m3u8')) return route.fulfill({ headers: { ...headers, 'content-type': 'video/mp4' }, body: fs.readFileSync(file) });
    const list = fs.readFileSync(file, 'utf8');
    // On air the list has no end, so the player shows its live badge
    const body = new URL(page.url()).pathname.includes('/live-') ? list.replace(/#EXT-X-(ENDLIST|PLAYLIST-TYPE:VOD)\n/g, '') : list;
    return route.fulfill({ headers: { ...headers, 'content-type': 'application/vnd.apple.mpegurl' }, body });
  });
  // No audio languages here: the editor leaves the panel out
  await page.route(/\/api\/videos\/shape-[a-z]+\/audio-tracks$/, (route) => route.fulfill({ status: 403, headers, json: { success: false } }));
  await page.route(/\/api\/live-streams\//, (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const { pathname } = new URL(route.request().url());
    const [, id, kind, shape] = /\/live-streams\/((live|ended|premiere)-([a-z]+))/.exec(pathname) ?? [];
    if (!id) return route.fulfill({ status: 404, headers, json: { success: false } });
    const media = `${API}/shapes/${shape}/master.m3u8`;
    const status = kind === 'ended' ? 'ended' : 'live';
    const state = {
      streamId: id, sessionId: null, status, sessionStatus: kind === 'premiere' ? null : status, kind: kind === 'premiere' ? 'premiere' : 'live', receiving: kind === 'live',
      playbackUrl: kind === 'live' ? media : null, vodUrl: kind === 'ended' ? media : null, startedAt: new Date(Date.now() - (kind === 'premiere' ? 1000 : 600_000)).toISOString(), endedAt: null,
      bitrateKbps: null, scheduledStartTime: AT, provider: null, qoe: { sampleRate: 0 }, ...(kind === 'premiere' ? { premiereVideoId: `shape-${shape}`, durationSeconds: 600 } : {}),
    };
    const result = pathname.endsWith('/ingest') ? { ingest: { protocol: 'rtmp', url: 'rtmps://live-in.example.test/live', streamKey: 'example-key-not-real', ffmpegExample: 'ffmpeg' }, state }
      : pathname.endsWith('/state') ? state
      : { stream: { id, title: TITLE[lang], channelId: 'c1', status, kind: state.kind, scheduledStartTime: AT, dateCreated: AT } };
    return route.fulfill({ headers, json: { success: true, result } });
  });
}

/** The screen between the sticky header and, on phones, the tab bar; the player; its control bar; its picture. */
const measure = (page: Page, selector: string) => page.locator(selector).first().evaluate((frame) => {
  const rect = (el: Element) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
  const player = frame.querySelector('.video-js')!;
  const video = frame.querySelector('video')!;
  const header = document.querySelector('header');
  const stuck = header && ['sticky', 'fixed'].includes(getComputedStyle(header).position);
  const buttons = [...player.querySelectorAll('.vjs-control-bar button')].map((el) => el.getBoundingClientRect()).filter((r) => r.width > 1);
  const tabs = [...document.querySelectorAll('.tabbar')].map((el) => el.getBoundingClientRect()).find((r) => r.height > 0);
  return {
    from: stuck ? Math.max(0, header.getBoundingClientRect().bottom) : 0, to: tabs?.top ?? window.innerHeight,
    player: rect(player), bar: rect(player.querySelector('.vjs-control-bar')!), column: rect(frame.parentElement!),
    // The rows the bar's buttons stand on, and how far they reach
    rows: new Set(buttons.map((r) => Math.round((r.top + r.bottom) / 2))).size, reach: Math.max(...buttons.map((r) => r.right)),
    fit: getComputedStyle(video).objectFit, natural: video.videoWidth / video.videoHeight, video: rect(video), scroll: window.scrollY,
  };
});

for (const [name, place] of Object.entries(PLACES)) {
  for (const lang of LANGS) {
    test(`The player fits the screen: ${name}, ${lang}`, async ({ context, page, baseURL }, info) => {
      test.setTimeout(240_000);
      const project = info.project.name as keyof typeof VIEWPORTS;
      await signIn(context, baseURL!, { channel: true });
      const cookie = (await context.cookies()).find((c) => c.name === 'al_ummah_session')!;
      await context.addCookies([{ ...cookie, value: cookie.value.replace('local-sweep-token', 'c1-premieres') }]);
      await mockApi(page);
      await answer(page, baseURL!, lang);
      // Every place the element under the player has been at, from the first paint on
      if (place.below) await page.addInitScript((sel) => {
        const seen: number[] = [];
        (window as unknown as { __below: number[] }).__below = seen;
        const look = () => {
          const el = document.querySelector(sel);
          if (el) { const y = Math.round(el.getBoundingClientRect().top + window.scrollY); if (seen.at(-1) !== y) seen.push(y); }
          requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      }, place.below);
      for (const viewport of VIEWPORTS[project]) {
        await page.setViewportSize(viewport);
        for (const shape of Object.keys(SHAPES) as Shape[]) {
          const at = `${name} ${lang} ${shape} ${viewport.width}x${viewport.height}`;
          await page.goto(`${name === 'embed' ? '' : `/${lang}`}${place.path(shape)}${name === 'embed' ? `?lang=${lang}` : ''}`, { timeout: 90_000 });
          if (name === 'embed') await page.getByTestId('embed-facade').click({ timeout: 60_000 });
          const video = page.locator(`${place.frame} video`).first();
          await expect(video, at).toBeAttached({ timeout: 60_000 });
          await expect.poll(() => video.evaluate((v: HTMLVideoElement) => (v.videoWidth ? v.videoWidth / v.videoHeight : 0)), { message: at, timeout: 30_000 }).toBeCloseTo(SHAPES[shape], 2);
          // The controls show once it has started
          await video.evaluate((v: HTMLVideoElement) => { v.muted = true; return v.play(); });
          await expect(page.locator(`${place.frame} .vjs-control-bar`).first(), at).toBeVisible();
          await page.waitForTimeout(500);
          if (!place.top) {
            // Rows above it still come and go (the tag suggestions show a line for a moment, 48px): scroll until it stays
            const top = () => page.locator(place.frame).first().evaluate((el) => el.getBoundingClientRect().top - document.querySelector('header')!.getBoundingClientRect().bottom);
            await expect(async () => {
              await page.evaluate((by) => window.scrollBy({ top: by, behavior: 'instant' as ScrollBehavior }), (await top()) - 8);
              await page.waitForTimeout(500);
              expect(Math.abs((await top()) - 8), `${at}: the player stays where it was scrolled to`).toBeLessThanOrEqual(1);
            }).toPass({ timeout: 20_000 });
          }
          const m = await measure(page, place.frame);
          if (SHOTS) {
            if (name !== 'embed') await applyTheme(page, 'fawanees', 'dark');
            await page.waitForTimeout(400);
            await page.screenshot({ path: `${SHOTS}/${name}-${shape}-${lang}-${viewport.width}x${viewport.height}-dark.png`, animations: 'disabled', scale: 'css' });
          }
          expect.soft(m.player.top, `${at}: the player starts under the header`).toBeGreaterThanOrEqual(m.from - 1);
          expect.soft(m.bar.bottom, `${at}: the controls are on the screen`).toBeLessThanOrEqual(m.to + 0.5);
          expect.soft(m.bar.height, `${at}: the controls show`).toBeGreaterThan(20);
          expect.soft(m.rows, `${at}: the controls are one row`).toBe(1);
          expect.soft(m.reach, `${at}: the controls are inside the player`).toBeLessThanOrEqual(m.player.right + 1);
          expect.soft(m.natural, `${at}: the picture keeps its shape`).toBeCloseTo(SHAPES[shape], 2);
          expect.soft(['contain', 'fill'], `${at}: the picture is not cropped`).toContain(m.fit);
          if ('fitted' in place) {
            expect.soft(m.player.width / m.player.height, `${at}: the frame has the video's shape`).toBeCloseTo(SHAPES[shape], 1);
            expect.soft(Math.abs(m.player.left + m.player.right - m.column.left - m.column.right), `${at}: the frame is in the middle`).toBeLessThan(3);
          }
          if (place.below) expect.soft(await page.evaluate(() => (window as unknown as { __below: number[] }).__below), `${at}: what is under the player stays where it is`).toHaveLength(1);
        }
      }
    });
  }
}
