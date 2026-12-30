import { mkdirSync } from 'node:fs';
import { expect, test, type Page, type Request, type WebSocketRoute } from '@playwright/test';
import { applyTheme, LANGS, mockApi, signIn } from './harness';

/**
 * A live notification never covers a page's Save or main action (src/lib/notices/keep-clear.ts): with the pointer
 * resting on it, which keeps it open, Save is pressed. It stays clear of the header, the tab bar and the player's
 * controls, and is still announced. STEADY_SHOTS=<folder> keeps a picture of every page.
 */
const SHOTS = process.env.STEADY_SHOTS;

const SCREENS = {
  phone: [{ name: 'phone', width: 390, height: 844 }, { name: 'phone-sideways', width: 844, height: 390 }],
  wide: [{ name: 'desktop', width: 1280, height: 800 }, { name: 'tablet', width: 820, height: 1180 }],
};
const PAGES = [
  { name: 'video-edit', path: '/studio/c1/content/videos/v1/edit', main: '[data-testid="video-edit-save"]' },
  { name: 'post-new', path: '/studio/c1/content/posts/new', main: '[data-save-bar]' },
  { name: 'layout', path: '/studio/c1/customisation/layout', main: '[data-save-bar]' },
  { name: 'upload', path: '/upload', main: '' },
] as const;

/** A press in the editor saves by a server action: a POST of the page with this header */
const saves = (r: Request) => r.method() === 'POST' && !!r.headers()['next-action'];

/** What the notice covers of the page's bars and main buttons, or '' */
const covered = (page: Page) => page.evaluate(() => {
  const notice = document.querySelector('[data-testid="realtime-toasts"]')!.getBoundingClientRect();
  const out: string[] = [];
  if (notice.top < 0 || notice.bottom > innerHeight || notice.height < 60) out.push(`the notice is at ${Math.round(notice.top)}–${Math.round(notice.bottom)} of ${innerHeight}`);
  if (getComputedStyle(document.querySelector('[data-testid="realtime-toasts"]')!).visibility === 'hidden') out.push('the notice is hidden');
  for (const el of document.querySelectorAll('[data-save-bar], button[type="submit"], [data-testid="video-edit-save"], nav.tabbar, .ah, .vjs-control-bar')) {
    const r = el.getBoundingClientRect();
    if (r.width && r.height && r.left < notice.right && r.right > notice.left && r.top < notice.bottom && r.bottom > notice.top) out.push(`${el.tagName}.${String(el.className).slice(0, 40)} ${el.getAttribute('data-testid') ?? ''}`);
  }
  return out.join('\n');
});

for (const lang of LANGS) {
  for (const entry of PAGES) {
    test(`${entry.name} ${lang}: a notification leaves Save free`, async ({ page, context, baseURL }, info) => {
      test.setTimeout(150_000);
      const sockets: WebSocketRoute[] = [];
      await page.routeWebSocket((url) => !/\/_next\//.test(url.pathname), (ws) => { sockets.push(ws); ws.onMessage(() => undefined); });
      await page.route('**/api/realtime/token', (route) => route.fulfill({ json: { ticket: 'wst_theme_sweep' } }));
      await signIn(context, baseURL!, { channel: true, token: 'c1-owner' });
      await mockApi(page);
      // The account's picture, for the screenshots
      await page.route(/\/avatar\/\d+\.svg/, (route) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path fill="#1f6f78" d="M0 0h8v8H0z"/><circle cx="4" cy="3" r="1.5" fill="#f4ede0"/><path fill="#f4ede0" d="M1.2 8a2.8 2.8 0 0 1 5.6 0z"/></svg>' }));
      let seq = 0;
      const push = (notificationKey: string, params: Record<string, string>) => {
        seq += 1;
        const data = { type: 'notification', notificationId: `clear-${Date.now()}-${seq}`, userId: 'x', notificationType: 'comment', notificationKey, params, actionUrl: '/notifications', persisted: false };
        sockets.forEach((ws) => ws.send(JSON.stringify({ type: 'notification', channel: 'user:x', timestamp: Date.now(), data })));
      };

      for (const screen of SCREENS[info.project.name.startsWith('phone') ? 'phone' : 'wide']) {
        await page.setViewportSize({ width: screen.width, height: screen.height });
        await page.goto(`/${lang}${entry.path}`, { timeout: 90_000 });
        if (entry.main) await expect(page.locator(entry.main).last()).toBeVisible({ timeout: 60_000 });
        await applyTheme(page, 'fawanees', 'dark');
        const notice = page.getByTestId('realtime-toasts');
        await expect(async () => {
          push('newSubscriber', { channelName: `Noor ${seq}` });
          await expect(notice).toBeVisible({ timeout: 2000 });
        }).toPass({ timeout: 30_000 });
        await notice.hover({ position: { x: 40, y: 12 } }); // a resting pointer keeps it open
        push('newComment', { videoTitle: 'Good deeds' });
        await expect(page.getByTestId('realtime-toast')).toHaveCount(2);

        for (const share of [0, 0.5, 1]) {
          await page.evaluate((s) => {
            for (const el of [document.scrollingElement!, ...document.querySelectorAll('main, #page-content, [data-studio-scroll]')]) el.scrollTop = (el.scrollHeight - el.clientHeight) * s;
          }, share);
          await page.waitForTimeout(400);
          if (SHOTS && share === 0) {
            mkdirSync(SHOTS, { recursive: true });
            await page.screenshot({ path: `${SHOTS}/notice-${entry.name}-${lang}-${screen.name}-${info.project.name}.png`, animations: 'disabled' });
          }
          expect.soft(await covered(page), `${entry.name} ${lang} ${screen.name}, ${share * 100}% down`).toBe('');
        }

        if (entry.name === 'video-edit') {
          const title = `Good deeds ${seq}`;
          const saved = page.waitForRequest((r) => saves(r) && !!r.postData()?.includes(title), { timeout: 15_000 });
          await page.getByTestId('video-edit-title-pair').locator('input').first().fill(title);
          await notice.hover({ position: { x: 40, y: 12 } });
          await page.getByTestId('video-edit-save').click({ timeout: 5000 });
          await saved;
        }
        await expect(page.getByTestId('realtime-toast-announcer')).not.toBeEmpty();
      }
    });
  }
}
