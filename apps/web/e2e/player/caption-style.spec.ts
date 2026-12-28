/**
 * The Caption style window (components/VideoPlayer/CaptionStyleDialog.tsx; docs/specs/VIDEO-PLAYER.md
 * section 5): each choice shows on the sample and on the video at once and is remembered on the device,
 * reset, every way out, focus, and the layout on wide screens, phones, short landscape screens and in
 * fullscreen. PLAYER_SHOTS=<folder> also saves the review pictures.
 */
import path from 'path';
import { expect, type Locator, type Page } from '@playwright/test';
import { animationsDone, openHarness, pauseAt, PLAYER_THEMES, startPlayback, test, type HarnessOptions } from './harness';

const KEY = 'vjs-text-track-settings';
const EN = 'WEBVTT\n\n00:00:00.000 --> 00:01:30.000\nWelcome, everyone. Today we talk about patience.\n';
const AR = 'WEBVTT\n\n00:00:00.000 --> 00:01:30.000\nالسلام عليكم ورحمة الله، وأهلا بكم في هذا اللقاء.\n';
const SIZES = 9;

const saved = (page: Page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? 'null') as Record<string, unknown> | null, KEY);
const save = (page: Page, values: Record<string, unknown>) =>
  page.addInitScript(([key, value]) => { if (!localStorage.getItem(key!)) localStorage.setItem(key!, value!); }, [KEY, JSON.stringify(values)]);
const dialogOf = (page: Page) => page.getByTestId('player-caption-style-dialog');
const cueText = (player: Locator) => player.locator('.vjs-text-track-display .vjs-text-track-cue > div').last();
const sample = (page: Page) => page.getByTestId('caption-style-sample');
const choice = (dialog: Locator, group: string, value: string) => dialog.locator(`.vjs-fanous-cs-section`).filter({ has: dialog.page().getByRole('heading', { name: group, exact: true }) }).locator(`[data-value="${value}"] input`);

/** The player paused on a caption in the page's language */
async function withCaption(page: Page, opts: HarnessOptions = {}): Promise<Locator> {
  const player = await openHarness(page, { src: 'dark', captions: { en: EN, ar: AR }, ...opts });
  await startPlayback(page, player);
  await pauseAt(page, player, 5);
  await player.locator('.vjs-fanous-settings').click();
  const menu = page.getByTestId('player-settings-menu');
  await menu.locator('[data-row="captions"]').click();
  await menu.locator(`[data-row="${opts.lang === 'ar' ? 1 : 0}"]`).click();
  await page.keyboard.press('Escape');
  await expect(cueText(player)).toBeVisible();
  return player;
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
    const rows = [...body.querySelectorAll<HTMLElement>('.vjs-fanous-cs-label, .vjs-fanous-cs-grid, .vjs-fanous-cs-size, .vjs-fanous-cs-segments, .vjs-fanous-cs-more')].filter((r) => r.offsetParent);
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
    for (const node of el.querySelectorAll<HTMLElement>('button, .vjs-fanous-cs-choice')) {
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
        ? { look: 'الشكل', font: 'الخط', color: 'لون النص', strength: 'وضوح النص', edge: 'حواف النص', background: 'الخلفية', band: 'الشريط' }
        : { look: 'Look', font: 'Font', color: 'Text color', strength: 'Text strength', edge: 'Text edge', background: 'Background', band: 'Band' };
      await expect(sample(page)).toHaveText(lang === 'ar' ? 'أهلا بكم' : 'Welcome');
      await expect(choice(dialog, names.look, 'usual')).toBeChecked();
      // The sample is drawn as the video's own caption, before and after every choice
      const alike = async () => expect(await drawn(sample(page))).toEqual(await drawn(cueText(player)));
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
      for (const font of ['proportionalSerif', 'monospaceSansSerif', 'monospaceSerif', 'casual', 'script', 'small-caps']) {
        await choice(dialog, names.font, font).check();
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
      await expect(choice(dialog, names.font, 'small-caps')).toBeChecked();
      await page.getByTestId('caption-style-reset').click();
      await expect(choice(dialog, names.look, 'usual')).toBeChecked();
      await expect(choice(dialog, names.font, 'proportionalSansSerif')).toBeChecked();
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
        const inside = () => sample(page).evaluate((el) => {
          const frame = el.closest('.vjs-fanous-cs-preview')!.getBoundingClientRect();
          return [...el.getClientRects()].every((r) => r.top >= frame.top && r.bottom <= frame.bottom && r.left >= frame.left && r.right <= frame.right);
        });
        await page.getByTestId('caption-size').fill(String(SIZES - 1));
        // Its lines are the tallest, and it is fetched only when chosen: measured once it is there
        await page.evaluate(() => document.fonts.load('16px "Tashkeel Captions"', 'ا'));
        for (const input of await dialog.locator('.vjs-fanous-cs-font input').all()) {
          await input.check();
          expect(await inside(), await input.getAttribute('value') ?? '').toBe(true);
        }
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
  expect(await drawn(sample(page))).toEqual(await drawn(cueText(player)));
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
          await page.getByTestId('caption-style-more').click();
          await shoot(page, `${name}-2-more`);
          await page.getByTestId('player-caption-style-body').evaluate((el) => { el.scrollTop = el.scrollHeight; });
          await shoot(page, `${name}-3-more-end`);
          if (scheme === 'light') return;
          await page.getByTestId('player-caption-style-body').evaluate((el) => { el.scrollTop = 0; });
          await dialog.locator('[data-value="vowel-marks"] input').check();
          await page.evaluate(() => document.fonts.load('16px "Tashkeel Captions"', 'ا'));
          await page.getByTestId('caption-vowel-marks-hint').scrollIntoViewIfNeeded();
          await shoot(page, `${name}-4-vowel-marks`);
          if (view === 'wide' || view === 'phone') {
            await dialog.locator('[data-value="clear"] input').check();
            await dialog.locator('[data-value="proportionalSerif"] input').check();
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
    });
  }
});
