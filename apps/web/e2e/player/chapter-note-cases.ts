/**
 * The "Current chapter" note and the captions share the top of a small frame. Whatever the captions'
 * size, language and place, the note never covers them: watched on every painted frame, from the seek
 * into a chapter until the note is gone, with the controls showing and then hidden.
 */
import path from 'path';
import { expect, type Locator, type Page } from '@playwright/test';
import { openHarness, startPlayback, test } from './harness';

/** Two lines as the second chapter (0:30) opens, then three: a caption that grows into the note */
const cues = (two: string, three: string) => `WEBVTT\n\n00:00:00.000 --> 00:00:31.500\n${two}\n\n00:00:31.500 --> 00:01:30.000\n${three}\n`;
const CAPTIONS = {
  en: cues('Welcome, everyone. Today we talk about\npatience, and about giving thanks.', 'Patience in hardship comes first,\nthen giving thanks in every state,\nand then we take your questions.'),
  ar: cues('السلام عليكم ورحمة الله وبركاته،\nنتحدث اليوم عن الصبر وعن الشكر.', 'الصبر عند الشدة يأتي أولا،\nثم الشكر في كل حال،\nوبعد ذلك نجيب عن أسئلتكم.'),
};
const TITLES = {
  en: ['Opening', 'Patience in hardship and in ease', 'Closing'],
  ar: ['المقدمة', 'الصبر في الشدة والرخاء', 'الخاتمة'],
} satisfies Record<string, [string, string, string]>;
/** Caption style's sizes: the smallest, the usual one, and the ones that take most of a small frame */
const SIZES = [0.5, 1, 1.5, 2, 4];
/** Watched through a whole note as well, while the captions change and the controls go */
const PLAYED = [1, 2, 4];

interface Watched { frames: number; shown: number; covered: number; worst: string }

async function showTrack(page: Page, player: Locator, lang: 'en' | 'ar'): Promise<void> {
  await player.locator('.vjs-fanous-settings').click();
  const menu = page.getByTestId('player-settings-menu');
  await menu.locator('[data-row="captions"]').click();
  await menu.locator(`[data-row="${lang === 'en' ? 0 : 1}"]`).click();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
}

/**
 * Goes into the second chapter and looks at every frame: playing, until the note has gone and the controls
 * with it; paused, where the controls stay up and hold the captions higher
 */
function watchNote(page: Page, size: number, paused: boolean): Promise<Watched> {
  return page.evaluate(async ({ fontPercent, paused }) => {
    const root = document.querySelector('.video-js.vjs-fanous') as HTMLElement & { player: { textTrackSettings: { setDefaults(): void; setValues(v: object): void; updateDisplay(): void } } };
    const media = root.querySelector('video')!;
    // 100% is the default, and setValues skips it
    root.player.textTrackSettings.setDefaults();
    root.player.textTrackSettings.setValues({ fontPercent });
    root.player.textTrackSettings.updateDisplay();
    // Back in the first chapter, its own note gone, before the one that is watched
    media.currentTime = 10;
    await new Promise((done) => setTimeout(done, 400));
    if (paused) media.pause();
    else await media.play();
    media.currentTime = paused ? 30.5 : 29.4;
    const out = { frames: 0, shown: 0, covered: 0, worst: '' };
    const until = performance.now() + (paused ? 1200 : 4600);
    return new Promise<typeof out>((done) => {
      const look = () => {
        out.frames++;
        const note = document.querySelector<HTMLElement>('.vjs-fanous-chapter-toast');
        const style = note && getComputedStyle(note);
        // In the browser's fullscreen only the fullscreen element is painted, and the note stands beside it
        const painted = !document.fullscreenElement || document.fullscreenElement.contains(note);
        if (note && style && painted && Number(style.opacity) > 0 && style.visibility === 'visible' && media.currentTime >= 30) {
          out.shown++;
          const n = note.getBoundingClientRect();
          for (const cue of root.querySelectorAll('.vjs-text-track-display .vjs-text-track-cue > div')) {
            const c = cue.getBoundingClientRect();
            const x = Math.min(n.right, c.right) - Math.max(n.left, c.left);
            const y = Math.min(n.bottom, c.bottom) - Math.max(n.top, c.top);
            if (x <= 0.5 || y <= 0.5) continue;
            out.covered++;
            out.worst ||= `${x.toFixed(0)}x${y.toFixed(0)}px at ${media.currentTime.toFixed(1)}s`;
          }
        }
        if (performance.now() < until) return;
        observer.disconnect();
        probe.remove();
        cancelAnimationFrame(frame);
        done(out);
      };
      // A resize observer runs after every animation callback and right before the paint, so this sees what the
      // viewer sees: a look from an animation callback can come before the note's own, in the same frame
      const probe = document.body.appendChild(document.createElement('div'));
      probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;visibility:hidden';
      const observer = new ResizeObserver(look);
      observer.observe(probe);
      let frame = requestAnimationFrame(function tick() {
        probe.style.width = probe.style.width === '1px' ? '2px' : '1px';
        frame = requestAnimationFrame(tick);
      });
    });
  }, { fontPercent: size, paused });
}

export interface NoteLayout {
  name: string;
  width: number;
  height: number;
  fullscreen?: boolean;
  /** The usual two lines leave room for the note here: it must still show */
  room?: boolean;
}

export function chapterNoteTests(layouts: NoteLayout[]): void {
  for (const lang of ['en', 'ar'] as const) {
    for (const layout of layouts) {
      test(`chapter note never covers a caption, ${lang}, ${layout.name}`, async ({ page }, info) => {
        test.skip(!!layout.fullscreen && info.project.name === 'mobile-webkit', 'an iPhone plays fullscreen in its own player: nothing of the page is drawn');
        await page.setViewportSize({ width: layout.width, height: layout.height });
        // The note stays away from the first-run touch hint: mobile-touch-hint.spec.ts
        await page.addInitScript(() => localStorage.setItem('playerGestureHintSeen', '1'));
        const player = await openHarness(page, { lang, captions: CAPTIONS, chapterTitles: TITLES[lang] });
        await startPlayback(page, player);
        await showTrack(page, player, lang);
        if (layout.fullscreen) {
          await player.locator('.vjs-fullscreen-control').click();
          await expect(player).toHaveClass(/vjs-fullscreen|vjs-full-window/);
        }
        // Off the progress bar: its time chip belongs to the pointer
        await page.mouse.move(1, 1);
        const seen: Record<string, Watched> = {};
        for (const size of SIZES) {
          seen[`${size * 100}% paused`] = await watchNote(page, size, true);
          if (process.env.PLAYER_SHOTS) await shoot(page, player, path.join(process.env.PLAYER_SHOTS, `${info.project.name}-${lang}-${layout.name.replaceAll(' ', '-')}-${size * 100}.png`), !!layout.fullscreen);
          if (PLAYED.includes(size)) seen[`${size * 100}% playing`] = await watchNote(page, size, false);
        }
        const covered = Object.entries(seen).filter(([, s]) => s.covered > 0).map(([size, s]) => `${size}: ${s.covered} of ${s.shown} frames, ${s.worst}`);
        expect(covered, 'the note over a caption').toEqual([]);
        // It gives way to captions, it is not simply gone
        if (layout.room) expect(seen['100% playing'].shown, 'frames with the note beside two lines').toBeGreaterThan(10);
      });
    }
  }
}

/** Paused at the second chapter's note: the frame, or the screen in fullscreen */
async function shoot(page: Page, player: Locator, file: string, whole: boolean): Promise<void> {
  if (whole) await page.screenshot({ path: file });
  else await player.screenshot({ path: file });
}
