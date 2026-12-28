import { expect, test, type Page } from '@playwright/test';
import { LANGS, MODES, applyTheme, mockApi, signIn } from './harness';

/**
 * Studio › Live › one stream: how to send it from OBS, over RTMP and over HTTPS, en and ar, desktop and phone. The
 * live API is answered here (no network, no real key). SHOTS_DIR keeps the pictures for a review.
 */
const SHOTS = process.env.SHOTS_DIR;
const SESSION = '00000000-0000-4000-8000-000000000001';
const KEY = `${SESSION}.1.example-key-not-real`;
const INGEST = {
  rtmp: { protocol: 'rtmp', url: 'rtmps://live-in.example.test/live', streamKey: KEY, ffmpegExample: `ffmpeg -re -i INPUT \\\n  -c:v libx264 -preset veryfast -b:v 4500k \\\n  -c:a aac -b:a 128k -ar 48000 \\\n  -f flv "rtmps://live-in.example.test/live/${KEY}"` },
  'https-hls': { protocol: 'https-hls', url: `https://live.example.test/ingest/${SESSION}`, streamKey: '1.example-key-not-real', ffmpegExample: `ffmpeg -re -i INPUT \\\n  -c:v libx264 -preset veryfast -b:v 2800k \\\n  -c:a aac -b:a 128k -ar 48000 \\\n  -f fifo -fifo_format hls "https://live.example.test/ingest/${SESSION}/1.example-key-not-real/%v/index.m3u8"` },
} as const;
const STATE = { streamId: 's1', sessionId: SESSION, status: 'scheduled', sessionStatus: 'provisioned', receiving: false, playbackUrl: null, vodUrl: null, startedAt: null, endedAt: null, bitrateKbps: null };

const TITLE = { en: 'Friday khutbah', ar: 'خطبة الجمعة' } as const;

async function answerLive(page: Page, baseURL: string, protocol: keyof typeof INGEST, title: string, state: object = STATE) {
  const headers = { 'access-control-allow-origin': baseURL, 'access-control-allow-headers': 'authorization, channelid, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
  await page.route('**/api/auth/token', (route) => route.fulfill({ json: { accessToken: 'c1-live', channelId: 'c1' } }));
  await page.route('**/api/session/cookie-size', (route) => route.fulfill({ status: 204 }));
  await page.route('**/api/live-streams/s1**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const result = /\/(ingest|start)$/.test(pathname) ? { ingest: INGEST[protocol], state }
      : pathname.endsWith('/state') ? state
      : { stream: { id: 's1', title, status: 'scheduled', kind: 'live' } };
    return route.fulfill({ headers, json: { success: true, result } });
  });
}

async function shoot(page: Page, path: string) {
  const original = page.viewportSize()!;
  const height = await page.evaluate(() => Math.max(document.documentElement.scrollHeight, ...[...document.querySelectorAll('main, [data-studio-scroll], .overflow-y-auto')].map((e) => e.scrollHeight + e.getBoundingClientRect().top)));
  await page.setViewportSize({ width: original.width, height: Math.min(Math.ceil(height), 6000) });
  // Each card is a glass layer the browser paints on its own: right after the resize one can still be empty. Two
  // pictures in a row that are the same mean every layer is there.
  let last: Buffer = Buffer.alloc(0);
  await expect(async () => {
    await page.waitForTimeout(300);
    const before = last;
    last = await page.screenshot({ path, animations: 'disabled', scale: 'css' });
    expect(last.equals(before), 'the page has stopped painting').toBe(true);
  }).toPass({ timeout: 20_000 });
  await page.setViewportSize(original);
}

for (const lang of LANGS) {
  for (const protocol of ['rtmp', 'https-hls'] as const) {
    test(`Go live steps over ${protocol} in ${lang}`, async ({ context, page, baseURL }, info) => {
      if (info.project.name === 'phone') await page.setViewportSize({ width: 390, height: 844 });
      await signIn(context, baseURL!, { channel: true });
      const cookie = (await context.cookies()).find(({ name }) => name === 'al_ummah_session')!;
      await context.addCookies([{ ...cookie, value: cookie.value.replace('local-sweep-token', 'c1-live') }]);
      await mockApi(page);
      await answerLive(page, baseURL!, protocol, TITLE[lang]);
      await page.goto(`/${lang}/studio/c1/content/live/s1`, { timeout: 90_000 });
      const encoder = page.getByTestId('studio-golive-encoder');
      await expect(encoder).toBeVisible({ timeout: 60_000 });
      await expect(encoder.getByTestId('studio-golive-steps').getByRole('listitem')).toHaveCount(protocol === 'rtmp' ? 4 : 3);
      await expect(encoder.getByTestId('studio-golive-obs')).toHaveCount(protocol === 'rtmp' ? 0 : 1);
      // The key shows nowhere until it is asked for
      expect(await encoder.innerText()).not.toContain('example-key-not-real');
      for (const mode of MODES) {
        await applyTheme(page, 'fawanees', mode);
        expect(await encoder.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= window.innerWidth + 1 && el.getBoundingClientRect().left >= -1), 'the settings fit the screen').toBe(true);
        const file = `go-live-${protocol}-${lang}-${info.project.name}-${mode}.png`;
        await shoot(page, SHOTS ? `${SHOTS}/${file}` : info.outputPath(file));
      }
      // A title in the other language keeps its own direction and starts where the page's lines do
      const title = page.getByTestId('studio-golive').getByRole('heading', { level: 1 });
      expect(await title.evaluate((el, other) => {
        const own = el.textContent;
        el.textContent = other;
        const range = document.createRange();
        range.selectNodeContents(el);
        const [text, line] = [range.getBoundingClientRect(), el.getBoundingClientRect()];
        const gap = document.documentElement.dir === 'rtl' ? line.right - text.right : text.left - line.left;
        el.textContent = own;
        return Math.abs(gap);
      }, TITLE[lang === 'ar' ? 'en' : 'ar'])).toBeLessThan(2);
      // Copy answers on the button, then the page says what to press in OBS
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await page.getByTestId('studio-golive-copy-key').click();
      await expect(page.getByTestId('studio-golive-copy-key')).toHaveAttribute('data-answer', 'copied');
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(INGEST[protocol].streamKey);
      await page.getByTestId('studio-golive-start').click();
      await expect(page.getByTestId('studio-golive-next')).toContainText(protocol === 'rtmp' ? 'Streaming' : 'Recording');
      const file = `go-live-${protocol}-${lang}-${info.project.name}-waiting.png`;
      await shoot(page, SHOTS ? `${SHOTS}/${file}` : info.outputPath(file));
    });
  }
}

for (const lang of LANGS) {
  test(`On air with old OBS settings in ${lang}: the status says to set OBS up again`, async ({ context, page, baseURL }, info) => {
    if (info.project.name === 'phone') await page.setViewportSize({ width: 390, height: 844 });
    await signIn(context, baseURL!, { channel: true });
    const cookie = (await context.cookies()).find(({ name }) => name === 'al_ummah_session')!;
    await context.addCookies([{ ...cookie, value: cookie.value.replace('local-sweep-token', 'c1-live') }]);
    await mockApi(page);
    await answerLive(page, baseURL!, 'https-hls', TITLE[lang], { ...STATE, status: 'live', sessionStatus: 'live', receiving: true, startedAt: '2026-12-28T10:00:00.000Z', bitrateKbps: 4500, viewers: 12, oldObsSettings: true });
    await page.goto(`/${lang}/studio/c1/content/live/s1`, { timeout: 90_000 });
    const hint = page.getByTestId('studio-golive-old-obs');
    await expect(hint).toBeVisible({ timeout: 60_000 });
    for (const mode of MODES) {
      await applyTheme(page, 'fawanees', mode);
      expect(await hint.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= window.innerWidth + 1 && el.getBoundingClientRect().left >= -1), 'the hint fits the screen').toBe(true);
      const file = `go-live-old-obs-${lang}-${info.project.name}-${mode}.png`;
      await shoot(page, SHOTS ? `${SHOTS}/${file}` : info.outputPath(file));
    }
  });
}
