/**
 * Caption style's option "With vowel marks" (lib/video/caption-font.ts; wiki AUN-CAPTIONS): Arabic
 * captions only, never Quran text, fetched only when on, remembered on the device.
 * PLAYER_SHOTS=<folder> also saves the pictures of the setting and of each kind of cue.
 */
import path from 'path';
import { expect, type Locator, type Page } from '@playwright/test';
import { animationsDone, layoutBox, openHarness, pauseAt, startPlayback, test } from './harness';

const AR = `WEBVTT

00:00:00.000 --> 00:00:10.000
السلام عليكم ورحمة الله، وأهلا بكم في هذا اللقاء.

00:00:10.000 --> 00:00:20.000
قال الله تعالى: ﴿قُلْ هُوَ ٱللَّهُ أَحَدٌ﴾ (الإخلاص ١)
المصدر: مؤسسة القرآن

00:00:20.000 --> 00:00:30.000
نتأمل اليوم معنى الصبر عند الشدة،
وكيف نشكر الله في كل حال.
`;
const EN = `WEBVTT

00:00:00.000 --> 00:01:30.000
Welcome, everyone. Today we talk about patience.
`;
const COPY = {
  en: { option: 'With vowel marks (tashkeel)', hint: 'For Arabic captions. The marks are added automatically and can have mistakes.' },
  ar: { option: 'بالتشكيل', hint: 'للترجمة العربية. تُضاف الحركات تلقائيًا وقد يقع فيها خطأ.' },
} as const;
const FONT = 'Tashkeel Captions';

async function showTrack(page: Page, player: Locator, row: '0' | '1'): Promise<void> {
  await player.locator('.vjs-fanous-settings').click();
  const menu = page.getByTestId('player-settings-menu');
  await menu.locator('[data-row="captions"]').click();
  await menu.locator(`[data-row="${row}"]`).click();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
}

async function openStyle(page: Page, player: Locator): Promise<Locator> {
  await player.locator('.vjs-fanous-settings').click();
  const menu = page.getByTestId('player-settings-menu');
  await menu.locator('[data-row="captions"]').click();
  await menu.locator('.vjs-fanous-mi-extra').first().click();
  const layer = page.getByTestId('player-caption-style-layer');
  await expect(layer).toBeVisible();
  return layer;
}

const cueBox = (player: Locator) => player.locator('.vjs-text-track-display .vjs-text-track-cue > div').last();
/** Each piece of the shown cue's text with the family it is drawn in; polled, as the player draws a cue again when the font or its file arrives */
const pieces = (player: Locator) =>
  cueBox(player).evaluate((box, font) => {
    const out: [string, boolean][] = [];
    const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) out.push([walk.currentNode.textContent!, getComputedStyle(walk.currentNode.parentElement!).fontFamily.includes(font)]);
    return out;
  }, FONT);
const loaded = (page: Page) => page.evaluate((font) => [...document.fonts].some((f) => f.family.includes(font) && f.status === 'loaded'), FONT);

for (const lang of ['en', 'ar'] as const) {
  for (const width of [undefined, 375] as const) {
    test(`vowel marks font, ${lang}, ${width ?? 'wide'}`, async ({ page }, info) => {
      const shot = async (name: string, full = false) => {
        const dir = process.env.PLAYER_SHOTS;
        if (!dir) return;
        const file = path.join(dir, `${info.project.name}-${lang}-${width ? 'phone' : 'wide'}-${name}.png`);
        if (full) await page.screenshot({ path: file });
        else await page.locator('.video-js.vjs-fanous').first().screenshot({ path: file });
      };
      if (width) await page.setViewportSize({ width, height: 700 });
      const fonts: string[] = [];
      page.on('request', (r) => { if (/tashkeel-captions-.*\.woff2/.test(r.url())) fonts.push(r.url()); });
      const errors: string[] = [];
      page.on('pageerror', (e) => {
        // Stock Firefox reports the test server's own reload socket as a page error; the site has none
        if (!/establish a connection to the server at ws:\/\/localhost:/.test(String(e))) errors.push(String(e));
      });
      let player = await openHarness(page, { lang, src: 'dark', captions: { en: EN, ar: AR } });
      await startPlayback(page, player);
      await pauseAt(page, player, 5);
      await showTrack(page, player, '1');
      await expect(cueBox(player)).toContainText('السلام');
      const usual = await pieces(player);
      expect(usual).toEqual([['السلام عليكم ورحمة الله، وأهلا بكم في هذا اللقاء.', false]]);
      expect(fonts).toEqual([]);
      await shot('1-arabic-usual-font');

      const layer = await openStyle(page, player);
      const option = layer.getByRole('switch', { name: COPY[lang].option });
      await expect(option).toHaveAccessibleDescription(COPY[lang].hint);
      // The word beside it shows marks without the 1.9 MB font
      expect(fonts).toEqual([]);
      await option.check();
      // A line in Arabic and a line in English, on every page
      await expect(layer.getByTestId('caption-style-sample-ar')).toHaveText('أهلا بكم');
      await expect(layer.getByTestId('caption-style-sample-en')).toHaveText('Welcome');
      await animationsDone(layer);
      await option.scrollIntoViewIfNeeded();
      await shot('2-setting', true);
      await layer.getByTestId('caption-style-done').click();
      await expect.poll(() => loaded(page)).toBe(true);
      expect(fonts).toHaveLength(1);
      await expect.poll(() => pieces(player)).toEqual([[usual[0]![0], true]]);
      await shot('3-arabic-vowel-marks');

      // Quran text: the usual font, and exactly the served marks
      await pauseAt(page, player, 15);
      await expect(cueBox(player)).toContainText('الإخلاص');
      await expect.poll(() => pieces(player)).toEqual([['قال الله تعالى:', true], [' ﴿قُلْ هُوَ ٱللَّهُ أَحَدٌ﴾ (الإخلاص ١)', false]]);
      await shot('4-quran');

      await pauseAt(page, player, 25);
      await expect(cueBox(player)).toContainText('نتأمل');
      // The taller lines stay above the control bar and inside their box
      const box = (await layoutBox(cueBox(player)));
      const bar = (await layoutBox(player.locator('.vjs-control-bar')));
      expect(box.y + box.height).toBeLessThanOrEqual(bar.y + 1);
      const inside = await cueBox(player).evaluate((el) => {
        const outer = el.getBoundingClientRect();
        return [...el.querySelectorAll('span')].flatMap((s) => [...s.getClientRects()]).every((r) => r.top >= outer.top - 1 && r.bottom <= outer.bottom + 1);
      });
      expect(inside).toBe(true);
      await shot('5-two-lines');

      // The other language keeps its font
      await showTrack(page, player, '0');
      await expect(cueBox(player)).toContainText('Welcome');
      await expect.poll(() => pieces(player)).toEqual([['Welcome, everyone. Today we talk about patience.', false]]);
      await shot('6-english');

      // Remembered on the device
      player = await openHarness(page, { lang, src: 'dark', captions: { en: EN, ar: AR } });
      await startPlayback(page, player);
      await pauseAt(page, player, 5);
      await showTrack(page, player, '1');
      await expect(cueBox(player)).toContainText('السلام');
      await expect.poll(() => pieces(player)).toEqual([[usual[0]![0], true]]);

      // Reset goes back to the usual font
      const again = await openStyle(page, player);
      await expect(again.getByRole('switch', { name: COPY[lang].option })).toBeChecked();
      await again.getByTestId('caption-style-reset').click();
      await again.getByTestId('caption-style-done').click();
      await expect.poll(() => pieces(player)).toEqual(usual);
      expect(errors).toEqual([]);
    });
  }
}
