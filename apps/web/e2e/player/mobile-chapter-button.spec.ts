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
          const button = document.querySelector('button[aria-controls="video-chapter-list"]')!;
          const b = button.getBoundingClientRect();
          return [...document.querySelectorAll<HTMLElement>('.video-js button, .video-js [role="slider"]')].filter((control) => {
            const c = control.getBoundingClientRect();
            const [left, right, top, bottom] = [Math.max(b.left, c.left), Math.min(b.right, c.right), Math.max(b.top, c.top), Math.min(b.bottom, c.bottom)];
            if (!control.checkVisibility() || right - left <= 0.5 || bottom - top <= 0.5) return false;
            // The pinned player slides over the chapter bar: what counts is which of the two is on top
            return button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
          }).map((control) => `${screen}: ${control.className.split(' ').slice(0, 2).join('.')}`);
        }, { screen: `${width}x${height} ${edge}` }));
      }
    }
    expect(covered).toEqual([]);

    // Still a full-size button that opens the list, whole on the screen, and takes the focus back
    for (const [width, height] of [[390, 844], [740, 360]] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      const size = await button.boundingBox();
      expect(Math.min(size!.width, size!.height)).toBeGreaterThanOrEqual(44);
      await button.click();
      await expect(page.locator('#video-chapter-list')).toBeInViewport({ ratio: 0.99 });
      if (process.env.PLAYER_SHOTS) await page.screenshot({ path: path.join(process.env.PLAYER_SHOTS, `${info.project.name}-list-${lang}-${width}.png`) });
      await page.keyboard.press('Escape');
      await expect(button).toBeFocused();
    }
  });
}
