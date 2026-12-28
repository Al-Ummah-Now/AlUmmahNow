/**
 * The vowel marks option of Caption style by touch (caption-style.spec.ts has the rest of the window):
 * a tap anywhere on its row turns it on and off, Arabic captions follow at once, the font chosen for
 * everything else stays, and the choice is there after a reload. Runs in the mobile projects (Pixel 7
 * Chrome, iPhone 15 Safari).
 */
import { expect, type Locator, type Page } from '@playwright/test';
import { animationsDone, openHarness, pauseAt, startPlayback, test } from './harness';

const MARKS = 'Tashkeel Captions';
const vtt = (text: string) => `WEBVTT\n\n00:00:00.000 --> 00:01:30.000\n${text}\n`;

async function openCaptions(page: Page, player: Locator): Promise<Locator> {
  await player.locator('.vjs-fanous-settings').tap();
  const menu = page.getByTestId('player-settings-menu');
  await menu.locator('[data-row="captions"]').tap();
  return menu;
}

/** The player paused on the Arabic caption */
async function withArabic(page: Page, lang: 'en' | 'ar'): Promise<Locator> {
  const player = await openHarness(page, { src: 'dark', lang, captions: { en: vtt('Welcome'), ar: vtt('شاهدوا YouTube معنا') } });
  await startPlayback(page, player);
  await pauseAt(page, player, 5);
  const menu = await openCaptions(page, player);
  await menu.locator('[data-row="1"]').tap();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  return player;
}

/** The first font of each piece of the caption on the video */
const fonts = (player: Locator) => player.locator('.vjs-text-track-display .vjs-text-track-cue > div').last().evaluate((box) => {
  const out: string[] = [];
  const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const text = walk.currentNode.textContent!.trim();
    if (text) out.push(`${text}|${getComputedStyle(walk.currentNode.parentElement!).fontFamily.split(',')[0]!.replace(/["']/g, '')}`);
  }
  return out;
});

for (const lang of ['en', 'ar'] as const) {
  test(`vowel marks turn on and off by touch, beside the font, ${lang}`, async ({ page }) => {
    const off = ['شاهدوا YouTube معنا|Courier New'];
    const on = [`شاهدوا|${MARKS}`, 'YouTube|Courier New', `معنا|${MARKS}`];
    let player = await withArabic(page, lang);
    await (await openCaptions(page, player)).locator('[data-row="extra"]').tap();
    await animationsDone(page.getByTestId('player-caption-style-dialog'));
    const row = page.getByTestId('caption-vowel-marks');
    const font = page.locator('.vjs-fanous-cs-font[data-value="monospaceSerif"]');
    await font.tap();
    await expect.poll(() => fonts(player)).toEqual(off);
    await expect(row.getByRole('switch')).not.toBeChecked();

    await row.tap();
    await expect(row.getByRole('switch')).toBeChecked();
    await expect.poll(() => fonts(player)).toEqual(on);
    await row.tap();
    await expect.poll(() => fonts(player)).toEqual(off);
    await row.tap();
    await expect(font.locator('input')).toBeChecked();
    await page.getByTestId('caption-style-done').tap();
    await expect(page.getByTestId('player-caption-style-dialog')).toHaveCount(0);

    player = await withArabic(page, lang);
    await expect.poll(() => fonts(player)).toEqual(on);
  });
}
