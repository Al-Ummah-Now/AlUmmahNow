/**
 * Play at the end of a video starts it again, and only the browser moves it there.
 *
 * play() at the end sends the browser to the start by itself. In Safari and on iPhone Video.js then went to 0 once more
 * while the browser was still on its way (`resetProgressBar_` in patches/video.js@*.patch), and in about 1 of 10 rounds
 * WebKit never finished: the picture stood still until lib/video/seek-recovery.ts tried again after 4 s. So the tests ask
 * who moved the video: a second move fails them every time, not only when it goes wrong. They also read the first painted
 * frames: time and bar show the start at once.
 */
import { expect, type Locator, type Page } from '@playwright/test';
import { openHarness, startPlayback, test, video } from './harness';

type PlayerEl = HTMLElement & { player: { play(): void } };
type Moves = { script: number[]; seeking: number[] };
/** What a painted frame shows: the time, how far the bar is (%), whether the player still looks ended, and whether the browser had told it of the start (`play`) by then */
type Frame = { ms: number; time: string; bar: number; ended: boolean; told: boolean };

/** Goes to just before the end; from the end on, every move of the video: by a script, and all the browser tells */
async function toTheEnd(player: Locator, playAtOnce: boolean): Promise<void> {
  await player.evaluate((el, playAtOnce) => {
    const v = el.querySelector('video')!;
    const moves: Moves = { script: [], seeking: [] };
    v.currentTime = v.duration - 1.5;
    v.addEventListener('ended', () => {
      const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')!;
      Object.defineProperty(v, 'currentTime', { configurable: true, get: () => time.get!.call(v) as number, set: (to: number) => { moves.script.push(to); time.set!.call(v, to); } });
      v.addEventListener('seeking', () => moves.seeking.push(v.currentTime));
      Object.assign(window, { moves });
      const frames: Frame[] = [];
      Object.assign(window, { frames });
      let told = false;
      v.addEventListener('play', () => { told = true; });
      const play = v.play.bind(v);
      v.play = () => {
        const start = performance.now();
        const width = (part: string) => el.querySelector(part)!.getBoundingClientRect().width;
        // Read after the frame's own callbacks, which draw the bar and the time
        const next = () => requestAnimationFrame(() => setTimeout(() => {
          const ms = Math.round(performance.now() - start);
          frames.push({ ms, time: el.querySelector('.vjs-current-time-display')!.textContent!, bar: Math.round((width('.vjs-play-progress') / width('.vjs-progress-holder')) * 100), ended: el.classList.contains('vjs-ended'), told });
          if (ms < 700) next();
        }));
        next();
        return play();
      };
      // What the Play button does, before the next video's countdown
      if (playAtOnce) (el as PlayerEl).player.play();
    }, { once: true });
  }, playAtOnce);
  await player.page().waitForFunction(() => 'moves' in window, undefined, { timeout: 30_000 });
}

async function expectOneWayBack(page: Page, byScript: number[]): Promise<void> {
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => !v.paused && !v.seeking && v.currentTime > 1 && v.currentTime < 15), 'it plays from the start').toBe(true);
  const frames = await page.evaluate(() => (window as unknown as { frames: Frame[] }).frames);
  const moves = await page.evaluate(() => (window as unknown as { moves: Moves }).moves);
  expect(moves.script, 'no second move by a script').toEqual(byScript);
  // `seeking` is told a moment later: the video may be some milliseconds past the start by then
  expect(new Set(moves.seeking.map((at) => Math.round(at * 10) / 10)), 'and it went only there').toEqual(new Set([0]));
  expect(frames.length, 'painted frames in 0.7 s; a busy machine paints few').toBeGreaterThan(1);
  expect(frames.filter((frame) => frame.time !== '0:00' && frame.time !== '0:01'), 'the time is that of the start from the first frame on').toEqual([]);
  expect(frames.filter((frame) => frame.bar > 5), 'so is the bar').toEqual([]);
  // `play` comes a moment after play(): now and then Firefox paints one frame in between
  expect(frames.filter((frame) => frame.ended && frame.told), 'and nothing looks ended').toEqual([]);
}

export function playAgainTests(press: (button: Locator) => Promise<void>): void {
  test('Play at the end starts the video again, once', async ({ page }) => {
    const player = await openHarness(page, { src: 'dark' });
    await startPlayback(page, player);
    await toTheEnd(player, true);
    await expectOneWayBack(page, []);
  });

  test('Watch again starts the video again, with its sound', async ({ page }) => {
    // No next video: its countdown is another test's (end-screen.spec.ts)
    const player = await openHarness(page, { src: 'dark', watch: false });
    await startPlayback(page, player);
    await video(page).evaluate((v: HTMLVideoElement) => { v.muted = false; });
    await toTheEnd(player, false);
    await press(page.getByTestId('player-replay'));
    // The button itself goes to the start, and then plays: the browser has no way of its own left
    await expectOneWayBack(page, [0]);
    expect(await video(page).evaluate((v: HTMLVideoElement) => v.muted)).toBe(false);
  });
}
