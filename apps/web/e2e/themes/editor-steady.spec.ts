import { expect, test } from '@playwright/test';
import { LANGS, mockApi, signIn, waitForApp } from './harness';

/**
 * The preview of the video editor stays where it was first drawn. What stands above it (collaborators, the kids check, the category's
 * suggestion, the Translate buttons) came in later and pushed it down: a press on Play that began on the button ended on the picture,
 * and nothing played. A vertical video's button is the smaller one: 32px were enough.
 */
const VIDEOS = { 'a wide video': 'v1', 'a vertical video': 'shape-tall' };
for (const lang of LANGS) for (const [name, video] of Object.entries(VIDEOS)) {
  test(`the video editor's preview keeps its place, ${name}, ${lang}`, async ({ context, page, baseURL }) => {
    await signIn(context, baseURL!, { channel: true, token: 'c1-credits' });
    await mockApi(page);
    // The browser's own answers come late, one after the other
    const late = (url: RegExp, ms: number) => page.route(url, async (route) => {
      await new Promise((done) => { setTimeout(done, ms); });
      await route.continue().catch(() => {});
    });
    await late(/\/api\/me\/features/, 600);
    await late(/\/api\/videos\/[^/]+\/(collaborators|kids-check)$/, 900);
    await page.addInitScript(() => {
      const seen: number[] = [];
      (window as unknown as { __seen: number[] }).__seen = seen;
      const look = () => {
        const item = document.querySelector('[data-testid="video-edit-preview"]');
        if (item?.getClientRects().length) {
          const top = Math.round(item.getBoundingClientRect().top + scrollY);
          if (Math.abs((seen.at(-1) ?? -9) - top) > 1) seen.push(top);
        }
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    });
    const answered = page.waitForResponse(/\/api\/me\/features\?channelId=c1/);
    await page.goto(`/${lang}/studio/c1/content/videos/${video}/edit`, { timeout: 90_000 });
    await waitForApp(page);
    await expect(page.getByTestId('video-edit-title-pair-translate-ar')).toBeVisible();
    await expect(page.getByTestId('collab-row')).toHaveCount(2);
    await expect(page.getByTestId('video-edit-kids-check')).toBeVisible();
    await answered;
    await page.waitForTimeout(1500);
    const seen = await page.evaluate(() => (window as unknown as { __seen: number[] }).__seen);
    expect(seen, `where it stood, from the first paint on: ${seen.join(', ')}`).toHaveLength(1);
  });
}
