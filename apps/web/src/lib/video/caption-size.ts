/**
 * How large captions are drawn, and that they stay in their place (docs/specs/VIDEO-PLAYER.md section 5).
 *
 * Video.js draws a caption at 5% of the caption area's height, times the viewer's size. On a phone that is
 * about 5px, so the usual size has a floor. The floor belongs under the usual size, before the viewer's
 * choice: put on the result, it made 50% to 200% the same 13px.
 *
 * Text larger than Video.js laid out no longer fits the box it was given, so the boxes are placed again:
 * from the edge they were near, one above the other, and smaller only when they would leave the area,
 * which ends above the controls.
 */

/** The usual (100%) size is never under this */
export const USUAL_FLOOR = 13;
/** A viewer may choose smaller than usual; the smallest step is never under this, or it cannot be read */
export const SMALLEST = 10;
/** Video.js's own size: a share of the caption area's height */
const SHARE = 0.05;

/** The usual size on a caption area of this height */
const usualSize = (areaHeight: number) => Math.max(videoJsSize(areaHeight), USUAL_FLOOR);
const videoJsSize = (areaHeight: number) => Math.round(areaHeight * SHARE * 100) / 100;

/** The size in px at the viewer's step (1 is the usual) */
export function captionSize(usual: number, percent: number): number {
  if (percent >= 1) return usual * percent;
  // From the smallest at 50% up to the usual at 100%, so that every step still differs from the next
  return Math.max(usual * percent, SMALLEST + (usual - SMALLEST) * Math.max(0, percent * 2 - 1));
}

/** The class of a player that shows a credit under its caption (useQuranCaptionCredit.ts) */
export const CAPTION_CREDIT_CLASS = 'vjs-fanous-caption-credit';
/** The credit's size under a caption of this size */
export const creditSize = (caption: number) => Math.max(11, Math.round(caption * 0.7));
/** The credit's line box (1.5) and padding, and 2px between it and the caption */
const creditRow = (caption: number) => Math.ceil(creditSize(caption) * 1.5) + 4;

/** Where Video.js laid out each caption, from the area's edges: it can hand out the same box again */
// tenant-safe: the player's own caption boxes in this page, kept by the box itself
const laidOut = new WeakMap<HTMLElement, { top: number; bottom: number }>();

/** The words' own box: the caption's is as wide as the picture */
const words = (cue: HTMLElement) => cue.firstElementChild!.getBoundingClientRect();
const tall = (cue: HTMLElement) => Math.max(cue.offsetHeight, words(cue).height);
const sum = (cues: HTMLElement[]) => cues.reduce((all, cue) => all + tall(cue), 0);

/**
 * Sizes the captions in one area, and places them again unless they are as Video.js laid them out. With a
 * `credit`, the captions at the bottom leave a row for it. The area keeps its height, which the size follows:
 * a lower one made the caption shrink as its credit came. Captions at the top stay where they are.
 */
export function sizeCaptions(area: HTMLElement, percent: number, credit = false): void {
  const all = [...area.children].filter((el): el is HTMLElement => el instanceof HTMLElement && !!el.firstElementChild);
  const height = area.getBoundingClientRect().height;
  if (!all.length || !height) return;
  const own = videoJsSize(height);
  const usual = usualSize(height);
  const wanted = captionSize(usual, percent);
  const draw = (size: number) => { for (const cue of all) cue.style.fontSize = `${size}px`; };
  // Vertical captions run down the picture: only their size changes
  const cues = all.filter((cue) => !cue.style.writingMode.startsWith('vertical'));
  if (!credit && wanted === own && !cues.some((cue) => laidOut.has(cue))) return draw(wanted);

  draw(own);
  for (const cue of cues) {
    cue.style.top = 'auto';
    cue.style.height = 'auto';
    if (laidOut.has(cue)) continue;
    const bottom = parseFloat(cue.style.bottom) || 0;
    laidOut.set(cue, { top: height - bottom - cue.offsetHeight, bottom });
  }

  // The credit stands at the bottom of the caption box, whose edge is this far under the area
  const inset = credit ? parseFloat(getComputedStyle(area).marginBottom) || 0 : 0;
  const row = (size: number) => (credit ? Math.max(0, creditRow(size) - inset) : 0);

  // Smaller only as far as it takes, and never under the usual size: longer text than that stays as it is
  draw(wanted);
  const fits = (size: number) => sum(cues) + row(size) <= height && cues.every((cue) => words(cue).width <= cue.clientWidth + 1);
  let drawn = wanted;
  if (wanted > usual && !fits(wanted)) {
    // The largest size that fits: a bigger step never comes out smaller than the one before it
    let [small, large] = [usual, wanted];
    while (large - small > 0.25) {
      const size = (small + large) / 2;
      draw(size);
      if (fits(size)) small = size;
      else large = size;
    }
    draw(small);
    drawn = small;
  }

  // Each grows away from the edge it is nearer to, and one after the other
  for (const edge of ['top', 'bottom'] as const) {
    const near = cues.filter((cue) => (laidOut.get(cue)!.top < laidOut.get(cue)!.bottom) === (edge === 'top'));
    let taken = edge === 'bottom' ? row(drawn) : 0;
    for (const cue of near.sort((a, b) => laidOut.get(a)![edge] - laidOut.get(b)![edge])) {
      const at = Math.max(0, Math.min(Math.max(laidOut.get(cue)![edge], taken), height - tall(cue)));
      cue.style.top = edge === 'top' ? `${at}px` : 'auto';
      cue.style.bottom = edge === 'bottom' ? `${at}px` : 'auto';
      taken = at + tall(cue);
    }
  }
}

/** Video.js keeps this share of the width free on every side of the caption area */
const AREA_MARGIN = 0.015;

/** The usual size on this player now, for the sample in Caption style */
export function usualSizeOn(player: HTMLElement | null | undefined): number {
  const box = player?.querySelector('.vjs-text-track-display')?.getBoundingClientRect();
  return usualSize(box ? box.height - 2 * AREA_MARGIN * box.width : 0);
}

interface DisplayLike {
  el(): HTMLElement;
  updateForTrack(tracks: unknown): void;
}
interface CaptionSizePlayer {
  getChild(name: string): unknown;
}

/** Sizes the captions each time Video.js draws them. */
export function keepCaptionSizes(player: CaptionSizePlayer): void {
  const display = player.getChild('textTrackDisplay') as DisplayLike | undefined;
  const settings = player.getChild('textTrackSettings') as { getValues(): Record<string, unknown> } | undefined;
  const draw = display?.updateForTrack?.bind(display);
  if (!display || !settings || !draw) return;
  display.updateForTrack = (tracks) => {
    draw(tracks);
    const area = display.el().firstElementChild;
    if (area instanceof HTMLElement) sizeCaptions(area, Number(settings.getValues().fontPercent) || 1, !!area.closest(`.${CAPTION_CREDIT_CLASS}`));
  };
}
