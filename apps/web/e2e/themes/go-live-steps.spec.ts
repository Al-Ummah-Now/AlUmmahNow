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

async function answerLive(page: Page, baseURL: string, protocol: keyof typeof INGEST) {
  const headers = { 'access-control-allow-origin': baseURL, 'access-control-allow-headers': 'authorization, channelid, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
  await page.route('**/api/auth/token', (route) => route.fulfill({ json: { accessToken: 'c1-live', channelId: 'c1' } }));
  await page.route('**/api/session/cookie-size', (route) => route.fulfill({ status: 204 }));
  await page.route('**/api/live-streams/s1**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const result = /\/(ingest|start)$/.test(pathname) ? { ingest: INGEST[protocol], state: STATE }
      : pathname.endsWith('/state') ? STATE
      : { stream: { id: 's1', title: 'Friday khutbah', status: 'scheduled', kind: 'live' } };
    return route.fulfill({ headers, json: { success: true, result } });
  });
}

async function shoot(page: Page, path: string) {
  const original = page.viewportSize()!;
  const height = await page.evaluate(() => Math.max(document.documentElement.scrollHeight, ...[...document.querySelectorAll('main, [data-studio-scroll], .overflow-y-auto')].map((e) => e.scrollHeight + e.getBoundingClientRect().top)));
  await page.setViewportSize({ width: original.width, height: Math.min(Math.ceil(height), 6000) });
  await page.waitForTimeout(100);
  await page.screenshot({ path, animations: 'disabled', scale: 'css' });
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
      await answerLive(page, baseURL!, protocol);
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
