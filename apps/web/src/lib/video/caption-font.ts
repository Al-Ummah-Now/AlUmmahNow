/**
 * The caption font "With vowel marks" in the web player: one more font in Caption style
 * (caption-style.ts). The font adds the marks as it draws (public/fonts/tashkeel-captions-*, built by
 * scripts/fonts/build-tashkeel-captions.py); the browser fetches it only once a caption uses it.
 *
 * Only the parts of an Arabic cue that are not Quran text get the font (caption-vowel-marks.ts): each
 * is wrapped in a cue class in the cue's text before Video.js lays the cue out, so its box is measured
 * with the font's taller lines.
 */
import { isArabicCaption, vowelMarkRuns } from './caption-vowel-marks';
import { SAVED_STYLE_KEY, VOWEL_MARKS_FAMILY, VOWEL_MARKS_FONT, savedValues } from './caption-style';
import { isCreditedCue, liftQuranCredits, type CreditTrackLike } from './quran-credit';

export const VOWEL_MARKS_CLASS = 'vjs-fanous-vowel-marks';
const FONT_SELECT = '.vjs-font-family select';

/** The player's saved choice, for Studio's caption preview, which has no player. */
export const vowelMarksSaved = (): boolean => savedValues().fontFamily === VOWEL_MARKS_FONT;

export function saveVowelMarks(on: boolean): void {
  const style = savedValues();
  if (on) style.fontFamily = VOWEL_MARKS_FONT;
  else delete style.fontFamily;
  try {
    window.localStorage.setItem(SAVED_STYLE_KEY, JSON.stringify(style));
  } catch {
    // Storage blocked: the choice lasts until the page closes
  }
}

interface CueLike {
  text?: string;
  displayState?: HTMLElement;
}
interface TrackLike extends CreditTrackLike {
  language?: string;
  cues?: ArrayLike<CueLike> | null;
  activeCues?: ArrayLike<CueLike> | null;
}

/** What was last written to each track's cues, and each wrapped cue's own text */
// tenant-safe: the player's own cues in this page, kept by the cue itself
const written = new WeakMap<object, { on: boolean; count: number; first?: CueLike; last?: CueLike }>();
// tenant-safe: the player's own cues in this page, kept by the cue itself
const ownText = new WeakMap<object, string>();

/** Wraps (or unwraps) the parts of a track's cues that the font draws. A track can load more cues, or load again with new ones, so it looks at each draw. */
export function setVowelMarks(track: TrackLike, on: boolean): void {
  const cues = Array.from(track.cues ?? []).filter((cue) => typeof cue?.text === 'string');
  const wanted = on && isArabicCaption(track.language);
  const before = written.get(track);
  if (!wanted && !before?.on) return;
  const [first, last] = [cues[0], cues[cues.length - 1]];
  if (before?.on === wanted && before.count === cues.length && before.first === first && before.last === last) return;
  // The credit line is read off the cue's own text, so it goes first
  liftQuranCredits(track);
  written.set(track, { on: wanted, count: cues.length, first, last });
  const texts = cues.map((cue) => ownText.get(cue) ?? cue.text!);
  const runs = wanted ? vowelMarkRuns(cues.map((cue, i) => ({ text: texts[i]!, credited: isCreditedCue(cue) }))) : [];
  cues.forEach((cue, i) => {
    const text = texts[i]!;
    const marked = (runs[i] ?? []).reduceRight((out, run) => `${out.slice(0, run.start)}<c.${VOWEL_MARKS_CLASS}>${out.slice(run.start, run.end)}</c>${out.slice(run.end)}`, text);
    if (marked === text) ownText.delete(cue);
    else ownText.set(cue, text);
    // Setting it makes Video.js draw the cue again, even when it is the same text
    if (cue.text !== marked) cue.text = marked;
  });
}

/** The active cues are laid out again at the next draw (the font arrived after they were drawn). */
function layOutAgain(tracks: ArrayLike<TrackLike>): void {
  for (const track of Array.from(tracks)) {
    if (track.mode !== 'showing') continue;
    for (const cue of Array.from(track.activeCues ?? [])) if (typeof cue?.text === 'string') cue.text = String(cue.text);
  }
}

interface DisplayLike {
  updateDisplay(): void;
  updateForTrack(tracks: TrackLike | TrackLike[]): void;
}
interface SettingsLike {
  el(): HTMLElement;
  restoreSettings(): void;
}
interface CaptionFontPlayer {
  getChild(name: string): unknown;
  textTracks(): ArrayLike<TrackLike>;
  on(event: string, fn: () => void): void;
  isDisposed?(): boolean;
}

/** Makes the font one of the values Video.js's settings can hold, and draws the captions with it. */
export function addVowelMarksFont(player: CaptionFontPlayer, doc: Document = document): void {
  const settings = player.getChild('textTrackSettings') as SettingsLike | undefined;
  const display = player.getChild('textTrackDisplay') as DisplayLike | undefined;
  const select = settings?.el().querySelector<HTMLSelectElement>(FONT_SELECT);
  if (!settings || !display || !select) return;

  const option = doc.createElement('option');
  option.value = VOWEL_MARKS_FONT;
  select.append(option);

  const chosen = () => select.value === VOWEL_MARKS_FONT;
  let loading = false;
  const loadFont = () => {
    if (loading || !chosen()) return;
    loading = true;
    doc.fonts?.load(`16px "${VOWEL_MARKS_FAMILY}"`, 'ا').then(
      () => {
        if (player.isDisposed?.()) return;
        layOutAgain(player.textTracks());
        display.updateDisplay();
      },
      () => {
        loading = false;
      },
    );
  };

  const draw = display.updateForTrack.bind(display);
  display.updateForTrack = (tracks) => {
    const list = Array.isArray(tracks) ? tracks : [tracks];
    const on = chosen();
    if (on) loadFont();
    for (const track of list) setVowelMarks(track, on);
    draw(tracks);
    if (!on) return;
    // Video.js has no face for this choice; what the font does not draw keeps the usual one
    for (const track of list) {
      for (const cue of Array.from(track.activeCues ?? [])) {
        const box = cue?.displayState?.firstElementChild as HTMLElement | null | undefined;
        if (box) box.style.fontFamily = 'sans-serif';
      }
    }
  };

  // The saved choice was read before this option existed
  settings.restoreSettings();
}
