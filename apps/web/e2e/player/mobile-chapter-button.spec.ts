/**
 * The chapter list's button never covers a control of the player, however the phone is held and
 * wherever the page is scrolled: it once floated over the fullscreen button (over Play in Arabic).
 */
import path from 'path';
import { expect } from '@playwright/test';
import { openHarness, pauseAt, startPlayback, test } from './harness';

const SCREENS = [[320, 640], [360, 740], [390, 844], [568, 320], [667, 375], [740, 360], [844, 390], [932, 430]] as const;

for (const lang of ['en', 'ar'] as const) {
  test(`chapter list button covers no control, ${lang}`, async ({ page }, info) => {
    test.setTimeout(180_000);
    await page.addInitScript(() => localStorage.setItem('playerGestureHintSeen', '1'));
    const player = await openHarness(page, { lang });
    await startPlayback(page, player);
    await pauseAt(page, player, 5);
    const button = page.locator('button[aria-controls="video-chapter-list"]');
    await expect(button).toBeVisible();
    const covered: string[] = [];
    for (const [width, height] of SCREENS) {
      await page.setViewportSize({ width, height });
      for (const edge of ['start', 'end'] as const) {
        await player.evaluate(async (el, block) => {
          el.scrollIntoView({ block, behavior: 'instant' });
          await new Promise((done) => setTimeout(done, 300));
        }, edge);
        if (process.env.PLAYER_SHOTS && edge === 'end') await page.screenshot({ path: path.join(process.env.PLAYER_SHOTS, `${info.project.name}-button-${lang}-${width}x${height}.png`) });
        covered.push(...await page.evaluate(({ screen }) => {
          const b = document.querySelector('button[aria-controls="video-chapter-list"]')!.getBoundingClientRect();
          return [...document.querySelectorAll<HTMLElement>('.video-js button, .video-js [role="slider"]')].filter((control) => {
            const c = control.getBoundingClientRect();
            return control.checkVisibility() && Math.min(b.right, c.right) - Math.max(b.left, c.left) > 0.5 && Math.min(b.bottom, c.bottom) - Math.max(b.top, c.top) > 0.5;
          }).map((control) => `${screen}: ${control.className.split(' ').slice(0, 2).join('.')}`);
        }, { screen: `${width}x${height} ${edge}` }));
      }
    }
    expect(covered).toEqual([]);

    // Still a full-size button that opens the list and takes the focus back
    const size = await button.boundingBox();
    expect(Math.min(size!.width, size!.height)).toBeGreaterThanOrEqual(44);
    await button.click();
    await expect(page.locator('#video-chapter-list')).toBeInViewport();
    await page.keyboard.press('Escape');
    await expect(button).toBeFocused();
  });
}
