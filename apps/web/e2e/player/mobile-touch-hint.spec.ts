/**
 * The first-run "Double-tap a side" hint (src/lib/video/gesture-hint.ts) shares the player with the
 * captions and the "Current chapter" note. Watched on every painted frame from the first Play: it never
 * covers a caption or the Play button, the note never shows with it, and its words and close button are on top.
 */
import path from 'path';
import { expect } from '@playwright/test';
import { openHarness, startPlayback, test } from './harness';

const cues = (two: string) => `WEBVTT\n\n00:00:00.000 --> 00:01:30.000\n${two}\n`;
const CAPTIONS = {
  en: cues('Welcome, everyone. Today we talk about\npatience, and about giving thanks.'),
  ar: cues('السلام عليكم ورحمة الله وبركاته،\nنتحدث اليوم عن الصبر وعن الشكر.'),
};
type PlayerEl = HTMLElement & {
  player: {
    textTrackSettings: { setDefaults(): void; setValues(v: object): void; updateDisplay(): void };
    textTracks(): ArrayLike<{ language: string; mode: string; kind: string }>;
  };
};

for (const lang of ['en', 'ar'] as const) {
  for (const layout of [
    { name: '320', width: 320, height: 640 },
    { name: '390', width: 390, height: 844 },
    { name: 'landscape', width: 740, height: 360 },
  ]) {
    for (const size of [1, 2]) {
      test(`touch hint keeps off the captions and the chapter note, ${lang}, ${layout.name}, captions ${size * 100}%`, async ({ page }, info) => {
        await page.setViewportSize({ width: layout.width, height: layout.height });
        const player = await openHarness(page, { lang, captions: CAPTIONS, chapterTitles: lang === 'en' ? ['Opening', 'Patience in hardship and in ease', 'Closing'] : ['المقدمة', 'الصبر في الشدة والرخاء', 'الخاتمة'] });
        await startPlayback(page, player);
        if (process.env.PLAYER_SHOTS) await player.screenshot({ path: path.join(process.env.PLAYER_SHOTS, `${info.project.name}-hint-${lang}-${layout.name}-${size * 100}-playing.png`) });
        const seen = await player.evaluate(async (el, { code, fontPercent }) => {
          const { player: vjs } = el as PlayerEl;
          const media = el.querySelector('video')!;
          vjs.textTrackSettings.setDefaults();
          vjs.textTrackSettings.setValues({ fontPercent });
          vjs.textTrackSettings.updateDisplay();
          const out = { frames: 0, hint: 0, note: 0, captions: 0, overCaption: 0, withNote: 0, hidden: 0 };
          const painted = (node: Element | null) => !!node && Number(getComputedStyle(node).opacity) > 0 && getComputedStyle(node).visibility === 'visible';
          const started = performance.now();
          let crossed = false;
          const probe = document.body.appendChild(document.createElement('div'));
          probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;visibility:hidden';
          await new Promise<void>((done) => {
            // Right before each paint (chapter-note-cases.ts)
            const observer = new ResizeObserver(() => {
              const at = performance.now() - started;
              // Captions on after a moment, the next chapter while the hint may still be up
              if (at > 500) for (const track of Array.from(vjs.textTracks())) if (track.language.startsWith(code) && track.mode !== 'showing' && track.kind !== 'chapters' && track.kind !== 'metadata') track.mode = 'showing';
              if (at > 2000 && !crossed) { crossed = true; media.currentTime = 29.5; }
              out.frames++;
              const touch = el.querySelector('.vjs-gesture-hint');
              const note = document.querySelector('.vjs-fanous-chapter-toast');
              const cues = [...el.querySelectorAll('.vjs-text-track-display .vjs-text-track-cue > div')];
              if (cues.length) out.captions++;
              if (painted(note)) out.note++;
              if (touch && painted(touch)) {
                out.hint++;
                const h = touch.getBoundingClientRect();
                if (painted(note)) out.withNote++;
                if (cues.some((cue) => {
                  const c = cue.getBoundingClientRect();
                  return Math.min(h.right, c.right) - Math.max(h.left, c.left) > 0.5 && Math.min(h.bottom, c.bottom) - Math.max(h.top, c.top) > 0.5;
                })) out.overCaption++;
                const x = touch.querySelector('button')!.getBoundingClientRect();
                const top = document.elementFromPoint(x.left + x.width / 2, x.top + x.height / 2);
                if (!top || !touch.contains(top)) out.hidden++;
              }
              if (at < 9000) return;
              observer.disconnect();
              cancelAnimationFrame(frame);
              probe.remove();
              done();
            });
            observer.observe(probe);
            let frame = requestAnimationFrame(function tick() {
              probe.style.width = probe.style.width === '1px' ? '2px' : '1px';
              frame = requestAnimationFrame(tick);
            });
          });
          return out;
        }, { code: lang, fontPercent: size });
        expect(seen.captions, 'frames with captions').toBeGreaterThan(20);
        expect({ overCaption: seen.overCaption, withNote: seen.withNote, hidden: seen.hidden }, JSON.stringify(seen)).toEqual({ overCaption: 0, withNote: 0, hidden: 0 });
      });
    }
  }

  for (const width of [320, 344, 390, 430]) {
    test(`touch hint never covers Play, ${lang}, ${width}`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 844 });
      const player = await openHarness(page, { lang });
      const hint = page.locator('.vjs-gesture-hint');
      const play = player.locator('.vjs-big-play-button');
      // Long enough for the hint to come up, where it has room
      const over = await player.evaluate(async (el) => {
        let frames = 0;
        const until = performance.now() + 2000;
        while (performance.now() < until) {
          await new Promise(requestAnimationFrame);
          const h = el.querySelector('.vjs-gesture-hint')?.getBoundingClientRect();
          const p = el.querySelector('.vjs-big-play-button')!.getBoundingClientRect();
          if (h && Math.min(h.right, p.right) > Math.max(h.left, p.left) && Math.min(h.bottom, p.bottom) > Math.max(h.top, p.top)) frames++;
        }
        return frames;
      });
      if (process.env.PLAYER_SHOTS) await player.screenshot({ path: path.join(process.env.PLAYER_SHOTS, `${info.project.name}-hint-play-${lang}-${width}.png`) });
      expect(over, 'frames with the hint over Play').toBe(0);
      const p = (await play.boundingBox())!;
      await page.touchscreen.tap(p.x + p.width / 2, p.y + p.height / 2);
      await expect(player).toHaveClass(/vjs-has-started/);
      // Play is gone: now there is room at every width
      await expect(hint).toBeVisible();
      if (process.env.PLAYER_SHOTS) await player.screenshot({ path: path.join(process.env.PLAYER_SHOTS, `${info.project.name}-hint-playing-${lang}-${width}.png`) });
    });
  }

  test(`touch hint gives way to the progress bar label under a mouse, ${lang}`, async ({ page }, info) => {
    await page.setViewportSize({ width: 320, height: 844 });
    const player = await openHarness(page, { lang, chapterTitles: lang === 'en' ? ['Opening', 'Patience in hardship and in ease', 'Closing'] : ['المقدمة', 'الصبر في الشدة والرخاء', 'الخاتمة'] });
    const hint = page.locator('.vjs-gesture-hint');
    const label = page.getByTestId('player-progress-tooltip');
    const p = (await player.locator('.vjs-big-play-button').boundingBox())!;
    await page.touchscreen.tap(p.x + p.width / 2, p.y + p.height / 2);
    await expect(hint).toBeVisible();
    const bar = (await player.locator('.vjs-progress-control').boundingBox())!;
    // Counting starts before the mouse arrives, right before each paint
    await page.evaluate(() => {
      const seen = { label: 0, over: 0 };
      const probe = document.body.appendChild(document.createElement('div'));
      probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;visibility:hidden';
      new ResizeObserver(() => {
        const h = document.querySelector('.vjs-gesture-hint')?.getBoundingClientRect();
        const l = document.querySelector('.vjs-fanous-tip')?.getBoundingClientRect();
        if (l) seen.label++;
        if (h && l && Math.min(h.right, l.right) > Math.max(h.left, l.left) && Math.min(h.bottom, l.bottom) > Math.max(h.top, l.top)) seen.over++;
      }).observe(probe);
      requestAnimationFrame(function tick() {
        probe.style.width = probe.style.width === '1px' ? '2px' : '1px';
        requestAnimationFrame(tick);
      });
      Object.assign(window, { hintUnderLabel: seen });
    });
    await page.mouse.move(bar.x + bar.width / 2, bar.y + bar.height / 2);
    await expect(label).toBeVisible();
    // Long enough for the hint to try to come back
    await page.waitForTimeout(1000);
    const seen = await page.evaluate(() => (window as unknown as { hintUnderLabel: { label: number; over: number } }).hintUnderLabel);
    expect(seen.label, 'frames with the label').toBeGreaterThan(5);
    expect(seen.over, 'frames with the label over the hint').toBe(0);
    await expect(label).toBeVisible();
    if (process.env.PLAYER_SHOTS) await player.screenshot({ path: path.join(process.env.PLAYER_SHOTS, `${info.project.name}-hint-label-${lang}-320.png`) });
    await page.mouse.move(bar.x + bar.width / 2, bar.y + 400);
    await expect(label).toHaveCount(0);
    await expect(hint).toBeVisible();
    if (process.env.PLAYER_SHOTS) await player.screenshot({ path: path.join(process.env.PLAYER_SHOTS, `${info.project.name}-hint-label-gone-${lang}-320.png`) });
  });

  for (const text of [100, 130, 200]) {
    test(`touch hint stays above the controls at every width, ${lang}, text ${text}%`, async ({ page }, info) => {
      test.slow();
      for (const [width, height, embed] of [[320, 640], [320, 640, true], [344, 844], [360, 740], [390, 844], [430, 932], [740, 360], [820, 1180]] as [number, number, boolean?][]) {
        const name = `${width}${embed ? '-embed' : ''}`;
        await page.setViewportSize({ width, height });
        const player = await openHarness(page, { lang });
        // Larger text as the browser setting does it; an embed starts the hint below its "Watch on" row (embed-frame.css)
        await page.addStyleTag({ content: `html { font-size: ${text}% !important; } ${embed ? '.vjs-gesture-hint { top: 48px !important; }' : ''}` });
        const p = (await player.locator('.vjs-big-play-button').boundingBox())!;
        await page.touchscreen.tap(p.x + p.width / 2, p.y + p.height / 2);
        await expect(player).toHaveClass(/vjs-has-started/);
        const hint = player.locator('.vjs-gesture-hint');
        // The smallest frames have no room for the words at a size to read: there it stays away
        const shows = !embed && !(width === 320 && text === 200);
        if (shows) await expect(hint, `${name}: it has room`).toBeVisible();
        else await page.waitForTimeout(1000);
        const at = await player.evaluate((el) => {
          const h = el.querySelector('.vjs-gesture-hint');
          if (!h) return null;
          const words = h.querySelector('span')!;
          const holder = el.querySelector('.vjs-progress-holder')!.getBoundingClientRect();
          // The handle is drawn around the middle of the bar, taller than it
          const handle = parseFloat(getComputedStyle(el.querySelector('.vjs-play-progress')!, '::before').height);
          const top = Math.min(holder.top, holder.top + holder.height / 2 - handle / 2, el.querySelector('.vjs-play-control')!.getBoundingClientRect().top);
          return { room: top - h.getBoundingClientRect().bottom, size: parseFloat(getComputedStyle(h).fontSize), cut: words.scrollWidth - words.clientWidth };
        });
        if (process.env.PLAYER_SHOTS) await player.screenshot({ path: path.join(process.env.PLAYER_SHOTS, `${info.project.name}-hint-controls-${lang}-${name}-text${text}.png`) });
        if (at) {
          expect(at.room, `${name}: above the controls ${JSON.stringify(at)}`).toBeGreaterThanOrEqual(4);
          expect(at.size, `${name}: never below the normal size`).toBeGreaterThanOrEqual(14);
          expect(at.cut, `${name}: no word cut`).toBeLessThanOrEqual(0);
        } else expect(shows, `${name}: it is there`).toBe(false);
        await page.evaluate(() => localStorage.removeItem('playerGestureHintSeen'));
      }
    });
  }

  test(`touch hint can be dismissed and stays away, ${lang}`, async ({ page }) => {
    const player = await openHarness(page, { lang });
    await startPlayback(page, player);
    const hint = page.locator('.vjs-gesture-hint');
    await expect(hint).toBeVisible();
    await hint.getByRole('button').click();
    await expect(hint).toHaveCount(0);
    await page.reload();
    await expect(page.locator('.video-js.vjs-fanous').first()).toBeVisible();
    await page.waitForTimeout(1500);
    await expect(hint).toHaveCount(0);
  });
}
