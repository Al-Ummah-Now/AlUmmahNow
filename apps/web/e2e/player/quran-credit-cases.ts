/**
 * The credit under a Quran caption, frame by frame from the moment it shows, on every shape of player: in line
 * with its caption, under it and off the controls, while the caption keeps its size and place. Also with a second
 * caption at the top of the picture, which stays whole.
 */
import path from 'path';
import { expect, type Page } from '@playwright/test';
import { pauseIn, showCaptions, tallVideo } from './caption-size-cases';
import { animationsDone, openHarness, startPlayback, test } from './harness';

const TEXT = {
  en: { speech: 'Peace be upon you, and welcome.', top: 'A second speaker, at the top', quran: '“Say, He is Allah, [who is] One,” (Saheeh International · Al-Ikhlas 112:1)\nSource: Quran Foundation' },
  ar: { speech: '‏السلام عليكم ومرحبا بكم.', top: '‏متحدث آخر، في الأعلى', quran: '‏﴿قُلْ هُوَ ٱللَّهُ أَحَدٌ﴾ (الإخلاص ١١٢:١)\n‏المصدر: مؤسسة القرآن' },
};
type Lang = keyof typeof TEXT;
const vtt = (lang: Lang, top: boolean) => `WEBVTT

00:00:00.000 --> 00:00:10.000
${TEXT[lang].speech}

${top ? `00:00:10.000 --> 00:00:40.000 line:0\n${TEXT[lang].top}\n\n` : ''}00:00:10.000 --> 00:00:40.000
${TEXT[lang].quran}
`;

interface Edges { left: number; right: number; top: number; bottom: number }
interface Frame { cues: (Edges & { font: number })[]; link: Edges; player: Edges; /** The picture's part for captions: a phone held upright letterboxes it */ area: Edges; controls: number }

/** Every frame from the first one with the credit until everything has long stopped moving */
const watch = (page: Page) => page.evaluate(() => new Promise<Frame[]>((done) => {
  const frames: Frame[] = [];
  const edges = (el: Element) => { const { left, right, top, bottom } = el.getBoundingClientRect(); return { left, right, top, bottom }; };
  let first = 0;
  const look = () => {
    const player = document.querySelector('.video-js')!;
    const cues = [...player.querySelectorAll('.vjs-text-track-display .vjs-text-track-cue > div')];
    const link = document.querySelector('[data-testid="player-quran-credit"]');
    if (cues.length && link) {
      first ||= performance.now();
      frames.push({
        // From the top down
        cues: cues.map((el) => ({ ...edges(el), font: parseFloat(getComputedStyle(el).fontSize) })).sort((a, b) => a.top - b.top),
        link: edges(link), player: edges(player), area: edges(player.querySelector('.vjs-text-track-display > div')!), controls: player.querySelector('.vjs-progress-holder')!.getBoundingClientRect().top,
      });
    }
    if (first && performance.now() - first > 1500) done(frames);
    else requestAnimationFrame(look);
  };
  look();
}));

export interface CreditLayout {
  name: string;
  width: number;
  height: number;
  fullscreen?: boolean;
  /** A Short's shape */
  tall?: boolean;
}

export function quranCreditTests(layouts: CreditLayout[]): void {
  for (const lang of ['en', 'ar'] as const) for (const layout of layouts) for (const top of [false, true]) {
    test(`the credit stays in line with its caption from the first frame on, ${lang}, ${layout.name}${top ? ', another caption at the top' : ''}`, async ({ page }, info) => {
      test.skip(!!layout.fullscreen && info.project.name === 'mobile-webkit', 'an iPhone plays fullscreen in its own player: it draws the captions itself');
      await page.setViewportSize({ width: layout.width, height: layout.height });
      await page.addInitScript(() => localStorage.setItem('playerGestureHintSeen', '1'));
      if (layout.tall) await tallVideo(page);
      const player = await openHarness(page, { lang, captions: { en: vtt('en', top), ar: vtt('ar', top) } });
      await startPlayback(page, player);
      if (layout.fullscreen) {
        await player.locator('.vjs-fullscreen-control').click();
        await expect(player).toHaveClass(/vjs-fullscreen|vjs-full-window/);
      }
      await pauseIn(page, 5);
      await showCaptions(player, lang);
      await animationsDone(player.locator('.vjs-text-track-display'));
      const seen = watch(page);
      await pauseIn(page, 20);
      const frames = await seen;
      if (process.env.PLAYER_SHOTS) await player.screenshot({ path: path.join(process.env.PLAYER_SHOTS, `credit-${info.project.name}-${lang}-${layout.name.replaceAll(' ', '-')}${top ? '-top' : ''}.png`) });

      expect(frames.length).toBeGreaterThan(5);
      const faults = new Set<string>();
      const start = frames[0]!;
      for (const { cues, link, player: frame, area, controls } of frames) {
        const cue = cues[cues.length - 1]!;
        const off = lang === 'ar' ? link.left - cue.left : link.right - cue.right;
        if (cues.length !== (top ? 2 : 1)) faults.add(`${cues.length} captions`);
        if (Math.abs(off) > 2) faults.add(`the credit is ${off.toFixed(1)}px out of line`);
        if (link.top < cue.bottom - 1 || link.top - cue.bottom > 12) faults.add(`the credit is ${(link.top - cue.bottom).toFixed(1)}px under its caption`);
        if (link.bottom > controls) faults.add('the credit is over the controls');
        for (const [i, c] of cues.entries()) {
          if (c.top < frame.top - 0.5 || c.left < frame.left - 0.5 || c.right > frame.right + 0.5) faults.add(`caption ${i + 1} is cut off (top ${(c.top - frame.top).toFixed(1)})`);
          const before = start.cues[i];
          if (before && (Math.abs(c.top - before.top) > 1 || Math.abs(c.right - c.left - before.right + before.left) > 1)) {
            faults.add(`caption ${i + 1} moves or changes size (${before.font} to ${c.font}px, top ${before.top.toFixed(1)} to ${c.top.toFixed(1)})`);
          }
        }
        if (top && cues.length === 2 && cues[0]!.bottom > cues[1]!.top + 1) faults.add('the captions overlap');
        if (top && cues[0]!.top - area.top > (area.bottom - area.top) / 3) faults.add('the top caption is not at the top');
      }
      expect([...faults]).toEqual([]);
    });
  }
}
