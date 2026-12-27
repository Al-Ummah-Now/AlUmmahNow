/**
 * Where the caption font "With vowel marks" may draw (wiki AUN-CAPTIONS, "Vowel marks font").
 *
 * The font (Tashkeel Captions, public/fonts) adds vowel marks to plain Arabic as it draws it, and
 * sometimes gets one wrong. In Quran text a wrong mark is serious, so Quran text never reaches the
 * font: these runs say which parts of a cue it draws, and everything else keeps the normal caption
 * font, with exactly the marks in the text.
 *
 * Quran text in a cue is:
 * - what stands between the Quran brackets ﴿ ﴾, as recognized verses are served (shared-types
 *   quranCueText), with the reference that follows. A bracket left open runs on into the next cues
 *   until it closes; one that never closes runs to the end of its cue.
 * - the whole cue, when it is credited to Quran Foundation or written with the Quran's own signs but
 *   has no brackets, or when its first bracket closes text that was never opened.
 *
 * The same rule and the same test lines are in the apps (Apple CaptionVowelMarks.swift, Android
 * CaptionVowelMarks.kt, desktop CaptionVowelMarks.cs).
 */

/** A part of a cue's text that the font draws: UTF-16 offsets, end not included. */
export interface MarkedRun {
  start: number;
  end: number;
}

export interface MarkableCue {
  text: string;
  /** The cue came with Quran Foundation's credit (already taken off the text) */
  credited?: boolean;
}

const OPEN = '\uFD3F';
const CLOSE = '\uFD3E';
/** Signs only the Quran's own spelling has: pause marks, small letters, alef wasla, open tanween */
const QURAN_SIGNS = /[\u06D6-\u06ED\u0671\u08F0-\u08F3]/;
const REFERENCE = /^[ \t]*(?:\([^()\n]*\)|\[[^[\]\n]*\])/;
const ARABIC_LETTER = /[\u0620-\u063F\u0641-\u064A\u066E-\u0670\u0672-\u06D3]/;
/** Cue tags and character references are code, not words; other scripts keep their own font */
const NOT_ARABIC = /<[^>]*>|&[^\s;&]+;|[A-Za-z0-9\u00C0-\u024F<>&]+/g;

export const isArabicCaption = (language: string | null | undefined): boolean => (language ?? '').split(/[-_]/)[0]!.toLowerCase() === 'ar';

function addRuns(text: string, from: number, to: number, runs: MarkedRun[]): void {
  const add = (start: number, end: number) => {
    while (start < end && /\s/.test(text[start]!)) start++;
    while (end > start && /\s/.test(text[end - 1]!)) end--;
    if (ARABIC_LETTER.test(text.slice(start, end))) runs.push({ start, end });
  };
  let start = from;
  for (const part of text.slice(from, to).matchAll(NOT_ARABIC)) {
    add(start, from + part.index);
    start = from + part.index + part[0].length;
  }
  add(start, to);
}

/** The runs the font draws in each cue of an Arabic track, in the track's order. */
export function vowelMarkRuns(cues: readonly MarkableCue[]): MarkedRun[][] {
  // The last cue that closes a bracket: one left open after it never closes
  let lastClose = -1;
  cues.forEach((cue, i) => {
    if (cue.text.includes(CLOSE)) lastClose = i;
  });
  let open = false;
  return cues.map((cue, i) => {
    const { text } = cue;
    const first = text.search(/[\uFD3E\uFD3F]/);
    const bracketed = first >= 0 || open;
    if (!bracketed && (cue.credited || QURAN_SIGNS.test(text))) return [];
    const reversed = !open && first >= 0 && text[first] === CLOSE;
    const runs: MarkedRun[] = [];
    let at = 0;
    while (at < text.length) {
      const next = text.indexOf(open ? CLOSE : OPEN, at);
      const end = next < 0 ? text.length : next;
      if (!open && !reversed) addRuns(text, at, end, runs);
      if (next < 0) break;
      at = next + 1;
      if (open) at += REFERENCE.exec(text.slice(at))?.[0].length ?? 0;
      open = !open;
    }
    if (open && i >= lastClose) open = false;
    // Signs of the Quran outside the brackets too: which words they belong to is not known
    return runs.some((run) => QURAN_SIGNS.test(text.slice(run.start, run.end))) ? [] : runs;
  });
}
