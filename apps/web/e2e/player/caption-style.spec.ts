/**
 * The Caption style window (components/VideoPlayer/CaptionStyleDialog.tsx; docs/specs/VIDEO-PLAYER.md
 * section 5): each choice shows on the sample and on the video at once and is remembered on the device,
 * vowel marks on Arabic captions are an option beside the font,
 * reset, every way out, focus, and the layout on wide screens, phones, short landscape screens and in
 * fullscreen. PLAYER_SHOTS=<folder> also saves the review pictures.
 */
import path from 'path';
import { expect, type Locator, type Page } from '@playwright/test';
import { animationsDone, openHarness, pauseAt, PLAYER_THEMES, startPlayback, test, type HarnessOptions } from './harness';

const KEY = 'vjs-text-track-settings';
const MARKS_KEY = 'aun.player.caption-vowel-marks';
const MARKS = 'Tashkeel Captions';
const EN = 'WEBVTT\n\n00:00:00.000 --> 00:01:30.000\nWelcome, everyone. Today we talk about patience.\n';
const AR = 'WEBVTT\n\n00:00:00.000 --> 00:01:30.000\nالسلام عليكم ورحمة الله، وأهلا بكم في هذا اللقاء.\n';
const SIZES = 9;

const saved = (page: Page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? 'null') as Record<string, unknown> | null, KEY);
const save = (page: Page, values: Record<string, unknown>) =>
  page.addInitScript(([key, value]) => { if (!localStorage.getItem(key!)) localStorage.setItem(key!, value!); }, [KEY, JSON.stringify(values)]);
const dialogOf = (page: Page) => page.getByTestId('player-caption-style-dialog');
const cueText = (player: Locator) => player.locator('.vjs-text-track-display .vjs-text-track-cue > div').last();
type Lang = 'en' | 'ar';
const sample = (page: Page, lang: Lang) => page.getByTestId(`caption-style-sample-${lang}`);
const marksSwitch = (page: Page) => page.getByTestId('caption-vowel-marks').getByRole('switch');
const font = (page: Page, value: string) => page.locator(`.vjs-fanous-cs-font[data-value="${value}"] input`);
const choice = (dialog: Locator, group: string, value: string) => dialog.locator(`.vjs-fanous-cs-section`).filter({ has: dialog.page().getByRole('heading', { name: group, exact: true }) }).locator(`[data-value="${value}"] input`);

/** The player paused on a caption in the page's language */
async function withCaption(page: Page, opts: HarnessOptions = {}): Promise<Locator> {
  const player = await openHarness(page, { src: 'dark', captions: { en: EN, ar: AR }, ...opts });
  await startPlayback(page, player);
  await pauseAt(page, player, 5);
  await showTrack(page, player, opts.lang ?? 'en');
  await expect(cueText(player)).toBeVisible();
  return player;
}

async function showTrack(page: Page, player: Locator, lang: Lang): Promise<void> {
  await player.locator('.vjs-fanous-settings').click();
  const menu = page.getByTestId('player-settings-menu');
  await menu.locator('[data-row="captions"]').click();
  await menu.locator(`[data-row="${lang === 'ar' ? 1 : 0}"]`).click();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
}

async function openStyle(page: Page, player: Locator): Promise<Locator> {
  await player.locator('.vjs-fanous-settings').click();
  const menu = page.getByTestId('player-settings-menu');
  await menu.locator('[data-row="captions"]').click();
  await menu.locator('[data-row="extra"]').click();
  const dialog = dialogOf(page);
  await expect(dialog).toBeVisible();
  await animationsDone(dialog);
  return dialog;
}

/** What the caption's words and the band behind them are drawn with */
const drawn = (text: Locator) => text.evaluate((el) => {
  const css = getComputedStyle(el);
  return { color: css.color, background: css.backgroundColor, shadow: css.textShadow, font: css.fontFamily, caps: css.fontVariantCaps, band: getComputedStyle(el.parentElement!).backgroundColor };
});

/** What is wrong with the window's layout: a control outside it, too small to press, cut, or off the grid */
async function layoutFaults(dialog: Locator): Promise<string[]> {
  return dialog.evaluate((el) => {
    const out: string[] = [];
    const body = el.querySelector<HTMLElement>('.vjs-fanous-cs-body')!;
    const frame = el.getBoundingClientRect();
    const say = (node: Element) => `${node.getAttribute('data-testid') ?? node.getAttribute('data-value') ?? node.className}`;
    for (const box of [el as HTMLElement, body]) if (box.scrollWidth > box.clientWidth) out.push(`sideways scroll: ${box.className}`);
    if (document.documentElement.scrollWidth > document.documentElement.clientWidth) out.push('the page scrolls sideways');
    if (frame.left < -0.5 || frame.right > innerWidth + 0.5 || frame.top < -0.5 || frame.bottom > innerHeight + 0.5) out.push('outside the screen');
    // Every row starts and ends on the same two lines
    const rows = [...body.querySelectorAll<HTMLElement>('.vjs-fanous-cs-label, .vjs-fanous-cs-grid, .vjs-fanous-cs-size, .vjs-fanous-cs-segments, .vjs-fanous-cs-switch, .vjs-fanous-cs-more')].filter((r) => r.offsetParent);
    const first = rows[0]!.getBoundingClientRect();
    for (const row of rows) {
      const r = row.getBoundingClientRect();
      if (Math.abs(r.left - first.left) > 0.6 || Math.abs(r.right - first.right) > 0.6) out.push(`off the grid: ${row.className}`);
    }
    // Tiles of one row share their top and height, and stand evenly
    for (const grid of body.querySelectorAll<HTMLElement>('.vjs-fanous-cs-grid, .vjs-fanous-cs-segments')) {
      if (!grid.offsetParent) continue;
      const tiles = [...grid.querySelectorAll(':scope > .vjs-fanous-cs-choice')].map((t) => ({ name: say(t), r: t.getBoundingClientRect() }));
      for (const { name, r } of tiles) {
        const mate = tiles.find((t) => Math.abs(t.r.top - r.top) < 3)!;
        if (Math.abs(mate.r.top - r.top) > 0.6 || Math.abs(mate.r.height - r.height) > 0.6) out.push(`uneven row: ${name}`);
        if (Math.abs(tiles[0]!.r.width - r.width) > 1) out.push(`uneven width: ${name}`);
      }
    }
    // Nothing is cut or too small to press
    for (const node of el.querySelectorAll<HTMLElement>('button, .vjs-fanous-cs-choice, .vjs-fanous-cs-switch')) {
      if (!node.offsetParent) continue;
      const r = node.getBoundingClientRect();
      if (r.width < 34 || r.height < 34) out.push(`small: ${say(node)} ${Math.round(r.width)}x${Math.round(r.height)}`);
      for (const text of node.querySelectorAll<HTMLElement>('span')) {
        const t = text.getBoundingClientRect();
        if (t.left < r.left - 0.6 || t.right > r.right + 0.6 || t.top < r.top - 0.6 || t.bottom > r.bottom + 0.6) out.push(`spills: ${say(node)}`);
        if (text.scrollWidth > text.clientWidth + 1 && getComputedStyle(text).display !== 'inline') out.push(`cut: ${say(node)}`);
      }
    }
    return out;
  });
}

for (const lang of ['en', 'ar'] as const) {
  test.describe(lang, () => {
    test('each choice shows on the sample and on the video, and comes back after a reload', async ({ page }) => {
      let player = await withCaption(page, { lang });
      const usual = await drawn(cueText(player));
      let dialog = await openStyle(page, player);
      const names = lang === 'ar'
        ? { look: 'الشكل', color: 'لون النص', strength: 'وضوح النص', edge: 'حواف النص', background: 'الخلفية', band: 'الشريط' }
        : { look: 'Look', color: 'Text color', strength: 'Text strength', edge: 'Text edge', background: 'Background', band: 'Band' };
      await expect(sample(page, lang)).toHaveText(lang === 'ar' ? 'أهلا بكم' : 'Welcome');
      await expect(marksSwitch(page)).not.toBeChecked();
      await expect(choice(dialog, names.look, 'usual')).toBeChecked();
      // The sample is drawn as the video's own caption, before and after every choice
      const alike = async () => expect(await drawn(sample(page, lang))).toEqual(await drawn(cueText(player)));
      await alike();

      for (const look of ['contrast', 'soft', 'clear']) {
        await choice(dialog, names.look, look).check();
        expect(await drawn(cueText(player)), look).not.toEqual(usual);
        await alike();
      }
      const before = (await cueText(player).evaluate((el) => parseFloat(getComputedStyle(el).fontSize)));
      await page.getByTestId('caption-size').fill('4');
      await expect(page.getByTestId('caption-size')).toHaveAttribute('aria-valuetext', lang === 'ar' ? /١٥٠/ : '150%');
      expect(await cueText(player).evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeCloseTo(before * 1.5, 0);
      await page.getByTestId('caption-size-larger').click();
      await expect(page.getByTestId('caption-size')).toHaveValue('5');
      for (const value of ['proportionalSerif', 'monospaceSansSerif', 'monospaceSerif', 'casual', 'script', 'small-caps']) {
        await font(page, value).check();
        await alike();
      }

      await expect(page.getByRole('heading', { name: names.color, exact: true })).toBeHidden();
      await page.getByTestId('caption-style-more').click();
      await choice(dialog, names.color, '#0FF').check();
      await choice(dialog, names.strength, '0.5').check();
      for (const edge of ['none', 'dropshadow', 'raised', 'depressed', 'uniform']) {
        await choice(dialog, names.edge, edge).check();
        await alike();
      }
      // A colour for a hidden background or band shows it
      await choice(dialog, names.background, '#00F').check();
      await expect(choice(dialog, names.background, '1')).toBeChecked();
      await choice(dialog, names.band, '#F00').check();
      await choice(dialog, names.band, '0.5').check();
      await alike();
      const chosen = await drawn(cueText(player));
      expect(chosen).toMatchObject({ color: 'rgba(0, 255, 255, 0.5)', background: 'rgb(0, 0, 255)', band: 'rgba(255, 0, 0, 0.5)', caps: 'small-caps' });
      const stored = { fontPercent: 1.75, fontFamily: 'small-caps', color: '#0FF', textOpacity: '0.5', backgroundColor: '#00F', backgroundOpacity: '1', edgeStyle: 'uniform', windowColor: '#F00', windowOpacity: '0.5' };
      expect(await saved(page)).toEqual(stored);
      // Straight away: the page closes with the window still open
      player = await withCaption(page, { lang });
      expect(await drawn(cueText(player))).toEqual(chosen);

      dialog = await openStyle(page, player);
      await expect(page.getByTestId('caption-size')).toHaveValue('5');
      await expect(font(page, 'small-caps')).toBeChecked();
      await marksSwitch(page).check();
      await page.getByTestId('caption-style-reset').click();
      await expect(marksSwitch(page)).not.toBeChecked();
      await expect(choice(dialog, names.look, 'usual')).toBeChecked();
      await expect(font(page, 'proportionalSansSerif')).toBeChecked();
      await expect(page.getByTestId('caption-size')).toHaveValue('2');
      expect(await drawn(cueText(player))).toEqual(usual);
      await alike();
    });

    test('closes with Done, the X, Escape and a tap outside, and focus returns to the player', async ({ page }) => {
      const player = await withCaption(page, { lang });
      const gear = player.locator('.vjs-fanous-settings');
      const outside = async () => {
        const box = (await dialogOf(page).boundingBox())!;
        await page.mouse.click(lang === 'ar' ? box.x + box.width + 30 : box.x - 30, box.y + 40);
      };
      const ways: [string, () => Promise<void>][] = [
        ['Done', () => page.getByTestId('caption-style-done').click()],
        ['X', () => page.getByTestId('player-caption-style-close').click()],
        ['Escape', () => page.keyboard.press('Escape')],
        ['outside', outside],
      ];
      for (const [name, leave] of ways) {
        const dialog = await openStyle(page, player);
        expect(await dialog.evaluate((el) => el.contains(document.activeElement)), `${name}: focus inside`).toBe(true);
        expect(await page.evaluate(() => document.body.style.overflow)).toBe('hidden');
        await leave();
        await expect(dialog, name).toHaveCount(0);
        await expect(gear, `${name}: focus back`).toBeFocused();
        expect(await page.evaluate(() => document.body.style.overflow)).toBe('');
      }
      // The video did not start or stop meanwhile
      expect(await page.evaluate(() => document.querySelector<HTMLVideoElement>('.video-js video')!.paused)).toBe(true);
    });

    test('works from the keyboard, and Tab stays inside', async ({ page, browserName }) => {
      const player = await withCaption(page, { lang });
      const dialog = await openStyle(page, player);
      await page.getByTestId('caption-size').focus();
      await page.keyboard.press(lang === 'ar' ? 'ArrowLeft' : 'ArrowRight');
      await expect(page.getByTestId('caption-size')).toHaveValue('3');
      await page.keyboard.press(lang === 'ar' ? 'ArrowRight' : 'ArrowLeft');
      await expect(page.getByTestId('caption-size')).toHaveValue('2');
      await page.keyboard.press('Home');
      await expect(page.getByTestId('caption-size-smaller')).toHaveAttribute('aria-disabled', 'true');
      await page.keyboard.press('End');
      await expect(page.getByTestId('caption-size')).toHaveValue(String(SIZES - 1));
      await dialog.locator('[data-value="usual"] input').focus();
      await page.keyboard.press('ArrowDown');
      await expect(dialog.locator('[data-value="contrast"] input')).toBeChecked();
      const marks = dialog.getByRole('switch', { name: lang === 'ar' ? 'بالتشكيل' : 'With vowel marks (tashkeel)', exact: true });
      await expect(marks).toHaveAccessibleDescription(lang === 'ar' ? 'للترجمة العربية. تُضاف الحركات تلقائيًا وقد يقع فيها خطأ.' : 'For Arabic captions. The marks are added automatically and can have mistakes.');
      await marks.focus();
      await page.keyboard.press('Space');
      await expect(marks).toBeChecked();
      await font(page, 'proportionalSansSerif').focus();
      await page.keyboard.press('ArrowDown');
      await expect(font(page, 'proportionalSerif')).toBeChecked();
      await expect(marks).toBeChecked();
      await marks.focus();
      await page.keyboard.press('Space');
      await expect(marks).not.toBeChecked();
      await expect(font(page, 'proportionalSerif')).toBeChecked();
      // Safari on a Mac tabs to buttons only when the reader turns it on
      if (browserName === 'webkit') return;
      await page.getByTestId('caption-style-done').focus();
      await page.keyboard.press('Tab');
      await expect(page.getByTestId('player-caption-style-close')).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(page.getByTestId('caption-style-done')).toBeFocused();
    });

    const screens = { wide: [1280, 800], phone: [390, 780], narrow: [320, 640], landscape: [740, 360], tablet: [820, 1100] } as const;
    for (const [name, [width, height]] of Object.entries(screens)) {
      test(`everything lines up and fits, ${name}`, async ({ page }) => {
        await page.setViewportSize({ width, height });
        const player = await openHarness(page, { lang, src: 'dark', captions: { en: EN, ar: AR } });
        await startPlayback(page, player);
        await pauseAt(page, player, 5);
        const dialog = await openStyle(page, player);
        expect(await layoutFaults(dialog)).toEqual([]);
        await page.getByTestId('caption-style-more').click();
        expect(await layoutFaults(dialog)).toEqual([]);
        // Title, sample and buttons stay in view while the choices scroll
        await page.getByTestId('player-caption-style-body').evaluate((el) => { el.scrollTop = el.scrollHeight; });
        for (const id of ['player-caption-style-close', 'caption-style-preview', 'caption-style-reset', 'caption-style-done']) await expect(page.getByTestId(id)).toBeInViewport({ ratio: 1 });
        // The sample stays whole at every size and in every font
        const inside = () => page.getByTestId('caption-style-preview').evaluate((frame) => {
          const box = frame.getBoundingClientRect();
          const lines = [...frame.querySelectorAll('[data-testid^="caption-style-sample-"]')].map((line) => [...line.getClientRects()]);
          const whole = lines.flat().every((r) => r.top >= box.top && r.bottom <= box.bottom && r.left >= box.left && r.right <= box.right);
          // The lines do not run into each other: some fonts' boxes are a little taller than their lines
          return whole && (lines.length < 2 || lines[0]![0]!.bottom <= lines[1]![0]!.top + 6);
        });
        await page.getByTestId('caption-size').fill(String(SIZES - 1));
        // Its lines are the tallest, and it is fetched only when chosen: measured once it is there
        await page.evaluate((font) => document.fonts.load(`16px "${font}"`, 'ا'), MARKS);
        for (const on of [false, true]) {
          await marksSwitch(page).setChecked(on);
          for (const input of await dialog.locator('.vjs-fanous-cs-font input').all()) {
            await input.check();
            expect(await inside(), `vowel marks ${on}, ${await input.getAttribute('value')}`).toBe(true);
          }
        }
        expect(await layoutFaults(dialog)).toEqual([]);
        if (name === 'phone' || name === 'narrow') {
          const box = (await dialog.boundingBox())!;
          expect([box.x, box.width, Math.round(box.y + box.height)]).toEqual([0, width, height]);
        }
      });
    }

    test('in fullscreen it opens over the video, and choices show', async ({ page }) => {
      const player = await withCaption(page, { lang });
      await player.hover();
      await player.locator('.vjs-fullscreen-control').click();
      await expect(player).toHaveClass(/vjs-fullscreen|vjs-full-window/);
      const dialog = await openStyle(page, player);
      expect(await page.evaluate(() => {
        const layer = document.querySelector('[data-testid="player-caption-style-layer"]')!;
        return document.fullscreenElement ? document.fullscreenElement.contains(layer) : layer.parentElement === document.body;
      })).toBe(true);
      expect(await layoutFaults(dialog)).toEqual([]);
      // The screen is taller than the picture: the caption still stands above the controls
      const overBar = async () => {
        const cue = (await cueText(player).boundingBox())!;
        return cue.y + cue.height - (await player.locator('.vjs-control-bar').boundingBox())!.y;
      };
      await expect.poll(overBar).toBeLessThanOrEqual(0);
      await dialog.locator('[data-value="contrast"] input').check();
      await expect.poll(overBar).toBeLessThanOrEqual(0);
      expect((await drawn(cueText(player))).color).toBe('rgb(255, 255, 0)');
      await page.getByTestId('caption-style-done').click();
      await expect(dialog).toHaveCount(0);
      await expect(player).toHaveClass(/vjs-fullscreen|vjs-full-window/);
    });
  });
}

test('choices saved by the earlier window load, and unknown ones do no harm', async ({ page }) => {
  await save(page, { backgroundColor: '#000', backgroundOpacity: '0.5', color: '#FF0', edgeStyle: 'dropshadow', fontFamily: 'casual', fontPercent: 1.25, textOpacity: '1', windowColor: '#FFF', windowOpacity: '0', later: 'x' });
  const player = await withCaption(page);
  expect(await drawn(cueText(player))).toMatchObject({ color: 'rgb(255, 255, 0)', background: 'rgba(0, 0, 0, 0.5)' });
  const dialog = await openStyle(page, player);
  await expect(page.getByTestId('caption-size')).toHaveValue('3');
  await expect(dialog.locator('[data-value="casual"] input')).toBeChecked();
  await expect(dialog.locator('[data-value="dropshadow"] input')).toBeChecked();
  expect(await drawn(sample(page, 'en'))).toEqual(await drawn(cueText(player)));
});

/** Each piece of the shown caption's text, with the first family it is drawn in */
const pieces = (player: Locator) => cueText(player).evaluate((box) => {
  const out: string[] = [];
  const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    if (!walk.currentNode.textContent!.trim()) continue;
    const css = getComputedStyle(walk.currentNode.parentElement!);
    out.push(`${walk.currentNode.textContent!.trim()}|${css.fontFamily.split(',')[0]!.replace(/["']/g, '')}`);
  }
  return out;
});
const vtt = (text: string) => `WEBVTT\n\n00:00:00.000 --> 00:01:30.000\n${text}\n`;

test('vowel marks and the font never change each other, on Arabic, English and mixed captions', async ({ page }) => {
  const fetched: string[] = [];
  page.on('request', (r) => { if (/tashkeel-captions-.*\.woff2/.test(r.url())) fetched.push(r.url()); });
  const captions = { en: vtt('Say شكرا to him'), ar: vtt('شاهدوا YouTube 2 معنا') };
  let player = await withCaption(page, { captions });
  await openStyle(page, player);
  await font(page, 'monospaceSerif').check();
  await page.getByTestId('caption-style-done').click();
  await showTrack(page, player, 'ar');
  await expect.poll(() => pieces(player)).toEqual(['شاهدوا YouTube 2 معنا|Courier New']);
  expect(fetched).toEqual([]);

  await openStyle(page, player);
  await marksSwitch(page).check();
  await expect(font(page, 'monospaceSerif')).toBeChecked();
  const on = [`شاهدوا|${MARKS}`, 'YouTube 2|Courier New', `معنا|${MARKS}`];
  await expect.poll(() => pieces(player)).toEqual(on);
  expect((await drawn(sample(page, 'ar'))).font).toContain(MARKS);
  expect((await drawn(sample(page, 'en'))).font).toContain('Courier New');
  await font(page, 'casual').check();
  await expect(marksSwitch(page)).toBeChecked();
  await expect.poll(() => pieces(player)).toEqual(on.map((piece) => piece.replace('Courier New', 'Comic Sans MS')));
  await page.getByTestId('caption-style-done').click();
  // Captions in other languages are left alone, as in the apps
  await showTrack(page, player, 'en');
  await expect.poll(() => pieces(player)).toEqual(['Say شكرا to him|Comic Sans MS']);
  expect(await saved(page)).toMatchObject({ fontFamily: 'casual' });
  expect(await page.evaluate((key) => localStorage.getItem(key), MARKS_KEY)).toBe('1');

  // The next visit: English captions do not fetch the file
  fetched.length = 0;
  player = await withCaption(page, { captions });
  await expect.poll(() => pieces(player)).toEqual(['Say شكرا to him|Comic Sans MS']);
  expect(fetched).toEqual([]);
  await showTrack(page, player, 'ar');
  await expect.poll(async () => (await pieces(player))[0]).toBe(`شاهدوا|${MARKS}`);
  await openStyle(page, player);
  await marksSwitch(page).uncheck();
  await expect(font(page, 'casual')).toBeChecked();
  await expect.poll(() => pieces(player)).toEqual(['شاهدوا YouTube 2 معنا|Comic Sans MS']);
  await expect(sample(page, 'ar')).toHaveCount(0);
});

test('the vowel marks font saved by an earlier version turns the option on', async ({ page }) => {
  await save(page, { fontFamily: 'vowel-marks', color: '#FF0' });
  const player = await withCaption(page, { captions: { en: vtt('Welcome'), ar: vtt('أهلا بكم') } });
  await expect.poll(() => pieces(player)).toEqual(['Welcome|sans-serif']);
  await showTrack(page, player, 'ar');
  await expect.poll(() => pieces(player)).toEqual([`أهلا بكم|${MARKS}`]);
  await openStyle(page, player);
  await expect(marksSwitch(page)).toBeChecked();
  await expect(font(page, 'proportionalSansSerif')).toBeChecked();
  await marksSwitch(page).uncheck();
  await expect.poll(() => pieces(player)).toEqual(['أهلا بكم|sans-serif']);
  expect(await saved(page)).toMatchObject({ fontFamily: 'proportionalSansSerif', color: '#FF0' });
});

test.describe('review pictures', () => {
  const dir = process.env.PLAYER_SHOTS;
  test.skip(!dir, 'only with PLAYER_SHOTS');
  const views = { wide: [1280, 800], phone: [390, 844], narrow: [320, 640], landscape: [844, 390], tablet: [820, 1180] } as const;
  const shoot = async (page: Page, name: string) => {
    await page.mouse.move(0, 0);
    await animationsDone(dialogOf(page));
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => Promise.all(['caption-still', 'caption-still-tile'].map((name) => {
      const img = new Image();
      img.src = `/player/${name}.svg`;
      return img.decode();
    })));
    await page.screenshot({ path: path.join(dir!, `${name}.png`) });
  };
  const marksOn = async (page: Page) => {
    await marksSwitch(page).check();
    await page.evaluate((family) => document.fonts.load(`16px "${family}"`, 'ا'), MARKS);
  };
  for (const lang of ['en', 'ar'] as const) {
    for (const scheme of ['dark', 'light'] as const) {
      for (const [view, [width, height]] of Object.entries(views)) {
        if (scheme === 'light' && !['wide', 'phone'].includes(view)) continue;
        test(`${lang} ${scheme} ${view}`, async ({ page }) => {
          await page.emulateMedia({ colorScheme: scheme });
          await page.setViewportSize({ width, height });
          const player = await withCaption(page, { lang, src: 'bright' });
          const dialog = await openStyle(page, player);
          const name = `${lang}-${scheme}-${view}`;
          await shoot(page, `${name}-1-open`);
          if (scheme === 'light') {
            await marksOn(page);
            await shoot(page, `${name}-4-vowel-marks`);
            await marksSwitch(page).uncheck();
          }
          await page.getByTestId('caption-style-more').click();
          await shoot(page, `${name}-2-more`);
          await page.getByTestId('player-caption-style-body').evaluate((el) => { el.scrollTop = el.scrollHeight; });
          await shoot(page, `${name}-3-more-end`);
          if (scheme === 'light') return;
          await page.getByTestId('player-caption-style-body').evaluate((el) => { el.scrollTop = 0; });
          await marksOn(page);
          await page.getByTestId('caption-vowel-marks').scrollIntoViewIfNeeded();
          await shoot(page, `${name}-4-vowel-marks`);
          if (view === 'wide' || view === 'phone') {
            await dialog.locator('[data-value="clear"] input').check();
            await font(page, 'proportionalSerif').check();
            await page.getByTestId('caption-size').fill('6');
            await page.getByTestId('player-caption-style-body').evaluate((el) => { el.scrollTop = 0; });
            await shoot(page, `${name}-5-changed`);
          }
        });
      }
    }
  }
  for (const theme of PLAYER_THEMES) {
    for (const lang of ['en', 'ar'] as const) {
      test(`theme ${theme} ${lang}`, async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const player = await withCaption(page, { lang, src: 'bright', theme, siteTheme: true });
        await openStyle(page, player);
        await shoot(page, `theme-${theme}-${lang}-1-open`);
        await page.getByTestId('caption-style-more').click();
        await shoot(page, `theme-${theme}-${lang}-2-more`);
        await page.getByTestId('player-caption-style-body').evaluate((el) => { el.scrollTop = 0; });
        await marksOn(page);
        await shoot(page, `theme-${theme}-${lang}-3-vowel-marks`);
      });
    }
  }
  for (const lang of ['en', 'ar'] as const) {
    test(`fullscreen ${lang}`, async ({ page }) => {
      const player = await withCaption(page, { lang, src: 'bright' });
      await player.hover();
      await player.locator('.vjs-fullscreen-control').click();
      await openStyle(page, player);
      await shoot(page, `${lang}-dark-fullscreen`);
      await marksOn(page);
      await shoot(page, `${lang}-dark-fullscreen-vowel-marks`);
    });
    test(`forced colors ${lang}`, async ({ page }) => {
      await page.emulateMedia({ forcedColors: 'active', colorScheme: 'dark' });
      await page.setViewportSize({ width: 390, height: 844 });
      await openStyle(page, await withCaption(page, { lang, src: 'bright' }));
      await shoot(page, `${lang}-forced-colors-1-open`);
      await marksOn(page);
      await shoot(page, `${lang}-forced-colors-2-vowel-marks`);
    });
  }
  for (const lang of ['en', 'ar'] as const) {
    for (const view of ['wide', 'phone', 'landscape'] as const) {
      test(`captions, vowel marks on and off, ${lang} ${view}`, async ({ page }) => {
        const [width, height] = views[view];
        await page.setViewportSize({ width, height });
        await save(page, { fontFamily: 'monospaceSerif', fontPercent: 1.25 });
        const captions = { en: vtt('Welcome, everyone.\nSay شكرا لكم to them.'), ar: vtt('السلام عليكم ورحمة الله،\nشاهدوا YouTube Kids معنا.') };
        const player = await withCaption(page, { lang, src: 'bright', captions });
        const shot = async (state: string) => {
          await page.mouse.move(0, 0);
          await page.screenshot({ path: path.join(dir!, `captions-${lang}-page-${view}-${state}.png`) });
        };
        await showTrack(page, player, 'ar');
        await expect.poll(async () => (await pieces(player)).join()).not.toContain(MARKS);
        await shot('ar-track-off');
        await openStyle(page, player);
        await marksOn(page);
        await page.getByTestId('caption-style-done').click();
        await expect.poll(async () => (await pieces(player)).join()).toContain(MARKS);
        await shot('ar-track-on');
        await showTrack(page, player, 'en');
        await shot('en-track-on');
      });
    }
  }
});
