/**
 * Every step of Caption size must change the caption by an amount a viewer can see, on every frame: a
 * floor on phones once drew 50% to 200% all at 13px. Bigger captions stay in the frame and off the
 * controls, 100% stays the usual size, and the sample in Caption style is what the player draws.
 */
import path from 'path';
import { expect, type Locator, type Page } from '@playwright/test';
import { animationsDone, openHarness, rect, routeFixtures, startPlayback, test } from './harness';

const STEPS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3, 4];
/** The usual size's floor and the smallest step's (src/lib/video/caption-size.ts) */
const USUAL_FLOOR = 13;
const SMALLEST = 10;
/** Fits every frame at 400%, so its size is the step's own */
const SHORT = { en: 'Patience', ar: 'الصبر' };
const LONG = {
  en: 'Welcome, everyone. Today we talk about\npatience, and about giving thanks.',
  ar: 'السلام عليكم ورحمة الله وبركاته،\nنتحدث اليوم عن الصبر وعن الشكر.',
};
/** One word for the first half, two lines after it */
const vtt = (lang: 'en' | 'ar') => `WEBVTT\n\n00:00:00.000 --> 00:00:40.000\n${SHORT[lang]}\n\n00:00:40.000 --> 00:01:30.000\n${LONG[lang]}\n`;
const CAPTIONS = { en: vtt('en'), ar: vtt('ar') };

type PlayerEl = HTMLElement & {
  player: {
    textTrackSettings: { setDefaults(): void; setValues(v: object): void; updateDisplay(): void };
    textTracks(): ArrayLike<{ language: string; mode: string; kind: string }>;
  };
};

const cue = (player: Locator) => player.locator('.vjs-text-track-display .vjs-text-track-cue > div').last();

async function showCaptions(player: Locator, lang: 'en' | 'ar'): Promise<void> {
  // The track list is filled once the subtitles API has answered
  await expect.poll(() => player.evaluate((el, code) => {
    for (const track of Array.from((el as PlayerEl).player.textTracks())) {
      if (track.kind === 'subtitles' || track.kind === 'captions') track.mode = track.language.startsWith(code) ? 'showing' : 'disabled';
    }
    return !!el.querySelector('.vjs-text-track-display .vjs-text-track-cue');
  }, lang), { message: `${lang} captions on screen` }).toBe(true);
}

async function setSize(player: Locator, size: number): Promise<void> {
  await player.evaluate(async (el, fontPercent) => {
    const { textTrackSettings } = (el as PlayerEl).player;
    // 100% is the default, and setValues skips it
    textTrackSettings.setDefaults();
    textTrackSettings.setValues({ fontPercent });
    textTrackSettings.updateDisplay();
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  }, size);
}

/**
 * Plays into a caption and pauses there, controls up. Not a seek while paused: WebKit and Firefox then sometimes
 * keep the old caption in fullscreen, whatever its size.
 */
async function pauseIn(page: Page, second: number): Promise<void> {
  await page.evaluate(async (at) => {
    const v = document.querySelector<HTMLVideoElement>('.video-js video')!;
    v.currentTime = at;
    await v.play();
  }, second);
  await page.waitForFunction((at) => {
    const v = document.querySelector<HTMLVideoElement>('.video-js video')!;
    if (v.currentTime < at + 0.3 || v.currentTime > at + 20) return false;
    v.pause();
    return true;
  }, second);
}

interface Drawn { size: number; usual: number; /** The share of the caption area it takes, by width or height */ fills: number; faults: string[] }

/** The caption's size as drawn, the usual size on this frame, and where the caption leaves its place */
const drawn = (player: Locator): Promise<Drawn> => player.evaluate((el, floor) => {
  const text = [...el.querySelectorAll<HTMLElement>('.vjs-text-track-display .vjs-text-track-cue > div')];
  const area = el.querySelector('.vjs-text-track-display > div')!.getBoundingClientRect();
  const frame = el.getBoundingClientRect();
  const bar = el.querySelector('.vjs-control-bar')!;
  const barUp = getComputedStyle(bar).opacity !== '0' && getComputedStyle(bar).display !== 'none';
  const faults: string[] = [];
  for (const node of text) {
    const r = node.getBoundingClientRect();
    const place = `${r.left.toFixed(0)},${r.top.toFixed(0)} to ${r.right.toFixed(0)},${r.bottom.toFixed(0)}`;
    if (r.left < frame.left - 1 || r.right > frame.right + 1 || r.top < frame.top - 1 || r.bottom > frame.bottom + 1) faults.push(`outside the frame (${place})`);
    if (barUp && r.bottom > bar.getBoundingClientRect().top + 1) faults.push(`over the controls (${place}, controls from ${bar.getBoundingClientRect().top.toFixed(0)})`);
  }
  const last = text[text.length - 1]!.getBoundingClientRect();
  return { size: parseFloat(getComputedStyle(text[text.length - 1]!).fontSize), fills: Math.max(last.width / area.width, last.height / area.height), usual: Math.max(floor, Math.round(area.height * 5) / 100), faults };
}, USUAL_FLOOR);

async function checkSteps(page: Page, player: Locator, shots: string): Promise<void> {
  const short: Drawn[] = [];
  const faults: string[] = [];
  for (const second of [5, 45]) {
    await pauseIn(page, second);
    await expect(cue(player)).toContainText(second === 5 ? /^\s*\S+\s*$/ : /\s\S+\s/);
    // The area's own transition, as the controls come up
    await page.waitForTimeout(400);
    for (const step of STEPS) {
      await setSize(player, step);
      const now = await drawn(player);
      if (second === 5) short.push(now);
      faults.push(...now.faults.map((f) => `${second === 5 ? 'one word' : 'two lines'} at ${step * 100}%: ${f}`));
      if (process.env.PLAYER_SHOTS && second === 45) await player.screenshot({ path: path.join(process.env.PLAYER_SHOTS, `${shots}-${step * 100}.png`) });
    }
  }
  const sizes = short.map((s) => s.size);
  const usual = short[STEPS.indexOf(1)]!;
  expect(usual.size, '100% is the usual size').toBeCloseTo(usual.usual, 1);
  expect(Math.min(...sizes), `the smallest step can be read (${sizes.join(', ')})`).toBeGreaterThanOrEqual(SMALLEST);
  for (let i = 1; i < STEPS.length; i++) {
    // A caption that already fills its place can only stay as large
    const capped = sizes[i]! < usual.size * STEPS[i]! - 0.5 && short[i]!.fills > 0.8;
    expect(sizes[i]! - sizes[i - 1]!, `${STEPS[i - 1]! * 100}% to ${STEPS[i]! * 100}% shows (${sizes.join(', ')})`).toBeGreaterThanOrEqual(capped ? 0 : 1);
  }
  // From the usual size up, the step is what it says, or as large as its place allows
  STEPS.forEach((step, i) => {
    const times = sizes[i]! / usual.size;
    if (step < 1) return;
    expect(times, `${step * 100}% of the usual size`).toBeLessThan(step + 0.05);
    if (times < step - 0.05) expect(short[i]!.fills, `${step * 100}% is ${times.toFixed(2)} times the usual size, so it must fill its place`).toBeGreaterThan(0.8);
  });
  expect(faults).toEqual([]);
}

/** Each step chosen in the window: the sample against the caption on the video */
async function checkSample(page: Page, player: Locator, lang: 'en' | 'ar', exact: boolean): Promise<void> {
  await pauseIn(page, 5);
  await setSize(player, 1);
  await player.locator('.vjs-fanous-settings').click();
  const menu = page.getByTestId('player-settings-menu');
  await menu.locator('[data-row="captions"]').click();
  await menu.locator('[data-row="extra"]').click();
  const dialog = page.getByTestId('player-caption-style-dialog');
  await expect(dialog).toBeVisible();
  await animationsDone(dialog);
  const slider = dialog.locator('.vjs-fanous-cs-size input[type="range"]');
  const seen: { step: number; sample: number; video: number }[] = [];
  for (const [i, step] of STEPS.entries()) {
    await slider.fill(String(i));
    await expect.poll(() => player.evaluate((el) => Number((el as unknown as { player: { textTrackSettings: { getValues(): { fontPercent?: number } } } }).player.textTrackSettings.getValues().fontPercent ?? 1))).toBe(step);
    const sample = await page.getByTestId(`caption-style-sample-${lang}`).evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    seen.push({ step, sample, video: (await drawn(player)).size });
  }
  const usual = seen[STEPS.indexOf(1)]!;
  for (const { step, sample, video } of seen) {
    const what = `the sample at ${step * 100}% (${JSON.stringify(seen)})`;
    // The sample's word is not the video's: only the video's can be too large for its place
    if (video < usual.video * step - 0.5) expect(sample, what).toBeGreaterThan(video);
    else if (exact) expect(sample, what).toBeCloseTo(video, 0);
    else expect(sample / usual.sample, what).toBeCloseTo(video / usual.video, 1);
  }
}

export interface SizeLayout {
  name: string;
  width: number;
  height: number;
  fullscreen?: boolean;
  /** The embed frame's player, which fills its frame */
  embed?: boolean;
  /** A Short's shape */
  tall?: boolean;
  /** Also compare Caption style's sample: 'exact' on a frame no larger than the sample's, else in proportion */
  sample?: 'exact' | 'proportion';
}

export function captionSizeTests(layouts: SizeLayout[]): void {
  for (const lang of ['en', 'ar'] as const) {
    for (const layout of layouts) {
      test(`every caption size shows, ${lang}, ${layout.name}`, async ({ page }, info) => {
        test.skip(!!layout.fullscreen && info.project.name === 'mobile-webkit', 'an iPhone plays fullscreen in its own player: it draws the captions itself');
        await page.setViewportSize({ width: layout.width, height: layout.height });
        // Its own spec: mobile-touch-hint.spec.ts
        await page.addInitScript(() => localStorage.setItem('playerGestureHintSeen', '1'));
        // The player takes a portrait frame from the video's own size; the fixture is a wide one
        if (layout.tall) await page.addInitScript(() => {
          Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { get: () => 360 });
          Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { get: () => 640 });
        });
        const player = layout.embed ? await openEmbed(page, lang) : await openHarness(page, { lang, captions: CAPTIONS });
        if (!layout.embed) await startPlayback(page, player);
        if (layout.tall) {
          await expect.poll(async () => { const r = await rect(player); return r.height > r.width; }).toBe(true);
        }
        await showCaptions(player, lang);
        if (layout.fullscreen) {
          await player.locator('.vjs-fullscreen-control').click();
          await expect(player).toHaveClass(/vjs-fullscreen|vjs-full-window/);
        }
        await checkSteps(page, player, `${info.project.name}-${lang}-${layout.name.replaceAll(' ', '-')}`);
        if (layout.sample) await checkSample(page, player, lang, layout.sample === 'exact');
      });
    }
  }
}

async function openEmbed(page: Page, lang: 'en' | 'ar'): Promise<Locator> {
  const { origin } = new URL(process.env.PLAYER_BASE_URL || `http://localhost:${process.env.PLAYER_PORT || 3101}`);
  await page.context().addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: origin }]);
  await page.route('**/api/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"success":true,"features":{}}' }));
  await routeFixtures(page, undefined, CAPTIONS);
  await page.goto(`/${lang}/dev/player?embed=1`);
  // A poster until the viewer presses it, which starts the video
  await page.getByTestId('embed-facade').click();
  const player = page.locator('.video-js.vjs-fanous').first();
  await expect(player).toBeVisible({ timeout: 60_000 });
  await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>('.video-js video')?.currentTime ?? 0) > 0.2, undefined, { timeout: 60_000 });
  return player;
}
