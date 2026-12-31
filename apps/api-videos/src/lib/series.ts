/**
 * Titles as numbers and the text around them, normalized: case, punctuation and spacing, Arabic tatweel,
 * diacritics and alef/yaa forms, Arabic-Indic digits. Numbers compare as integers, so "01" → "02" and
 * "9" → "10", never "1" → "11" by text. Read by the suggested playlists (lib/playlistSuggest) and by the
 * next video of a series (lib/playlistSuggest/next.ts), which share one reading of a title.
 */
interface Parsed {
  /** Text around the numbers: texts.length === nums.length + 1 */
  texts: string[];
  nums: number[];
}

const ARABIC_MARKS = /[ؐ-ًؚ-ٰٟۖ-ۭ]/g;
const LATIN_MARKS = /[̀-ͯ]/g;

/** Lower-case, unmarked, Latin digits, single spaces between words. */
export function normalizeTitle(title: string): string {
  return title
    .normalize('NFKC')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .normalize('NFD')
    .replace(LATIN_MARKS, '')
    .replace(ARABIC_MARKS, '')
    .replace(/ـ/g, '')
    .normalize('NFC')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function parseTitle(title: string): Parsed {
  const text = normalizeTitle(title);
  const texts: string[] = [];
  const nums: number[] = [];
  let last = 0;
  for (const m of text.matchAll(/\d+/g)) {
    texts.push(text.slice(last, m.index));
    nums.push(parseInt(m[0], 10));
    last = (m.index ?? 0) + m[0].length;
  }
  texts.push(text.slice(last));
  return { texts, nums };
}
