/**
 * The first-run "Double-tap the sides" hint (src/lib/video/gesture-hint.ts) shares the player with the
 * captions and the "Current chapter" note. Watched on every painted frame from the first Play: it never
 * covers a caption, the note never shows with it, and its words and close button are on top.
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
        const hint = page.locator('.vjs-gesture-hint');
        await expect(hint, 'shows before the video plays').toBeVisible();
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

  for (const width of [320, 344, 390]) {
    test(`touch hint never takes a tap meant for Play, ${lang}, ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      const player = await openHarness(page, { lang });
      const hint = page.locator('.vjs-gesture-hint');
      await expect(hint).toBeVisible();
      const h = (await hint.boundingBox())!;
      const play = (await player.locator('.vjs-big-play-button').boundingBox())!;
      // On a small player the hint reaches over the button: tap Play there, where only the hint could take it
      const y = Math.min(h.y + h.height - 3, play.y + play.height / 2);
      expect(y, 'a point on Play').toBeGreaterThan(play.y + 3);
      await page.touchscreen.tap(play.x + play.width / 2, y);
      await expect(player).toHaveClass(/vjs-has-started/);
    });
  }

  test(`touch hint can be dismissed and stays away, ${lang}`, async ({ page }) => {
    await openHarness(page, { lang });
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
