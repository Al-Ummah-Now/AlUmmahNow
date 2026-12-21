/**
 * Natural title order (owner, 2026-12-16: a playlist of «… المجلس الأول» to
 * «… المجلس العاشر» sorted by title came out الأول، التاسع، الثالث …).
 *
 * A numeric collator orders digits by value ("Part 2" before "Part 10") but
 * reads number words as letters. naturalTitleKey() rewrites the number words
 * of a title as digits first, so a collator with `numeric: true` orders them
 * by value too:
 *
 * - Arabic ordinals and cardinals, masculine and feminine, with or without
 *   «ال», hamza and alef variants (الأول = الاول), compounds (الحادي عشر,
 *   الحادي والعشرون, المائة, الحادي عشر بعد المائة), 1 to 199.
 * - English ordinals and cardinals (first … tenth, twenty-first, Part Two).
 * - Arabic-Indic digits (٠-٩, ۰-۹) as digits.
 *
 * The words before and after a number keep their text and compare as usual.
 * Used by every title sort: playlists sorted by title on the server
 * (sortPlaylistVideoIds) and the bulk rename / upload queue order
 * (naturalCompare), so every client sees one order.
 */

/** Arabic-Indic (٠-٩) and extended (۰-۹) digits as Latin, for comparing and parsing only. */
export function toLatinDigits(text: string): string {
  return text
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

/** One spelling per word: no diacritics or tatweel, one alef, ى as ي, ة as ه, lower case. */
function normalizeWord(word: string): string {
  return word
    .toLowerCase()
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ئ/g, 'ي')
    .replace(/ؤ/g, 'و');
}

const words = (list: string, value: number, into: Map<string, number>) => {
  for (const w of list.split(' ')) into.set(normalizeWord(w), value);
};

/** 1-9: ordinals (masculine, feminine) and cardinals. */
const UNITS = new Map<string, number>();
words('أول أولى حادي حادية واحد واحدة', 1, UNITS);
words('ثاني ثان ثانية اثنان اثنين اثنتان اثنتين', 2, UNITS);
words('ثالث ثالثة ثلاث ثلاثة', 3, UNITS);
words('رابع رابعة أربع أربعة', 4, UNITS);
words('خامس خامسة خمس خمسة', 5, UNITS);
words('سادس سادسة ست ستة', 6, UNITS);
words('سابع سابعة سبع سبعة', 7, UNITS);
words('ثامن ثامنة ثمان ثماني ثمانية', 8, UNITS);
words('تاسع تاسعة تسع تسعة', 9, UNITS);

/** 10 on its own; عشر / عشرة after a unit make 11-19. */
const TEN = new Map<string, number>();
words('عاشر عاشرة عشر عشرة', 10, TEN);
const TEEN = new Set(['عشر', 'عشره'].map(normalizeWord));

const TENS = new Map<string, number>();
words('عشرون عشرين', 20, TENS);
words('ثلاثون ثلاثين', 30, TENS);
words('أربعون أربعين', 40, TENS);
words('خمسون خمسين', 50, TENS);
words('ستون ستين', 60, TENS);
words('سبعون سبعين', 70, TENS);
words('ثمانون ثمانين', 80, TENS);
words('تسعون تسعين', 90, TENS);

const HUNDRED = new Set(['مائة', 'مئة', 'مائه', 'مئه', 'مئوي'].map(normalizeWord));
const AFTER = normalizeWord('بعد');

/** The word without «ال» (and, when allowed, a leading «و»: والعشرون). */
function stems(word: string, allowAnd: boolean): string[] {
  const out = [word];
  const bare = (w: string) => (w.startsWith('ال') && w.length > 3 ? w.slice(2) : null);
  const b = bare(word);
  if (b) out.push(b);
  if (allowAnd && word.startsWith('و') && word.length > 2) {
    const rest = word.slice(1);
    out.push(rest);
    const rb = bare(rest);
    if (rb) out.push(rb);
  }
  return out;
}

function lookup(word: string, table: Map<string, number> | Set<string>, allowAnd = false): number | null {
  for (const s of stems(word, allowAnd)) {
    if (table instanceof Set) {
      if (table.has(s)) return 100;
    } else {
      const v = table.get(s);
      if (v !== undefined) return v;
    }
  }
  return null;
}

/** "and" was the word's own prefix (والعشرون), not the stem (واحد). */
function hasAnd(word: string): boolean {
  return word.startsWith('و') && !UNITS.has(word) && !UNITS.has(word.replace(/^ال/, ''));
}

/** An Arabic number under 100 starting at words[i]: [value, words used]. */
function arabicBelowHundred(w: readonly string[], i: number): [number, number] | null {
  const unit = lookup(w[i], UNITS);
  if (unit !== null) {
    const next = w[i + 1];
    if (next !== undefined && stems(next, false).some((s) => TEEN.has(s))) return [10 + unit, 2];
    if (next !== undefined && hasAnd(next)) {
      const tens = lookup(next, TENS, true);
      if (tens !== null) return [unit + tens, 2];
    }
    return [unit, 1];
  }
  const ten = lookup(w[i], TEN);
  if (ten !== null) return [ten, 1];
  const tens = lookup(w[i], TENS);
  if (tens !== null) return [tens, 1];
  return null;
}

/** An Arabic number starting at words[i] (1-199): [value, words used]. */
function arabicNumber(w: readonly string[], i: number): [number, number] | null {
  if (lookup(w[i], HUNDRED) !== null) {
    // المائة والحادي عشر
    const next = w[i + 1];
    if (next !== undefined && next.startsWith('و')) {
      const rest = arabicBelowHundred([next.slice(1), ...w.slice(i + 2)], 0);
      if (rest) return [100 + rest[0], 1 + rest[1]];
    }
    return [100, 1];
  }
  const below = arabicBelowHundred(w, i);
  if (!below) return null;
  // الحادي عشر بعد المائة
  const [value, used] = below;
  if (w[i + used] === AFTER && w[i + used + 1] !== undefined && lookup(w[i + used + 1], HUNDRED) !== null) return [100 + value, used + 2];
  return below;
}

// tenant-safe: filled below, then only read
const EN_UNITS = new Map<string, number>();
['one first', 'two second', 'three third', 'four fourth', 'five fifth', 'six sixth', 'seven seventh', 'eight eighth', 'nine ninth'].forEach((pair, i) => words(pair, i + 1, EN_UNITS));
// tenant-safe: as EN_UNITS
const EN_TEENS = new Map<string, number>();
['ten tenth', 'eleven eleventh', 'twelve twelfth', 'thirteen thirteenth', 'fourteen fourteenth', 'fifteen fifteenth', 'sixteen sixteenth', 'seventeen seventeenth', 'eighteen eighteenth', 'nineteen nineteenth'].forEach((pair, i) => words(pair, i + 10, EN_TEENS));
// tenant-safe: as EN_UNITS
const EN_TENS = new Map<string, number>();
['twenty twentieth', 'thirty thirtieth', 'forty fortieth', 'fifty fiftieth', 'sixty sixtieth', 'seventy seventieth', 'eighty eightieth', 'ninety ninetieth'].forEach((pair, i) => words(pair, (i + 2) * 10, EN_TENS));
const EN_HUNDRED = new Set(['hundred', 'hundredth']);

/** An English number starting at words[i] (1-199): [value, words used]. */
function englishNumber(w: readonly string[], i: number): [number, number] | null {
  let at = i;
  let value = 0;
  // "one hundred (and) twenty-first", "a hundred", "hundredth"
  if ((w[at] === 'one' || w[at] === 'a') && EN_HUNDRED.has(w[at + 1])) at += 1;
  if (EN_HUNDRED.has(w[at])) {
    value = 100;
    at += 1;
    if (w[at] === 'and' && w[at + 1] !== undefined && (EN_UNITS.has(w[at + 1]) || EN_TEENS.has(w[at + 1]) || EN_TENS.has(w[at + 1]))) at += 1;
  }
  const tens = EN_TENS.get(w[at]);
  if (tens !== undefined) {
    value += tens;
    at += 1;
    const unit = EN_UNITS.get(w[at]);
    if (unit !== undefined) {
      value += unit;
      at += 1;
    }
  } else {
    const teen = EN_TEENS.get(w[at]) ?? EN_UNITS.get(w[at]);
    if (teen !== undefined) {
      value += teen;
      at += 1;
    }
  }
  return value > 0 && at > i ? [value, at - i] : null;
}

/** Word runs (letters and their marks). */
const WORD = /[\p{L}\p{M}]+/gu;
/**
 * Slashes are separators, like a space (owner 2026-12-16): «الزاد/المجلس الثاني», "Part 2/Lesson
 * 10", "1\2". Never inside a number or a word, never joining two number words, and written as a
 * space in the key, so "A/B", "A\B" and "A B" compare equal. "/" and "\" plus their
 * full-width, division and fraction forms (Arabic titles use the same "/").
 */
const SLASHES = /[\/\\\uFF0F\uFF3C\u2215\u2044\u29F5]/g;
/** What may sit between the words of one number: spaces, a hyphen (twenty-first). */
const JOINER = /^[\s ‏‎-]*$/;

/**
 * The title with its number words written as digits, for a numeric
 * collator: «شرح المجلس الحادي عشر» → «شرح المجلس 11», "Part Two" →
 * "Part 2", «الدرس ١٢» → «الدرس 12». Titles with no number come back as they
 * are (Arabic-Indic digits aside).
 */
export function naturalTitleKey(title: string): string {
  const text = toLatinDigits(title);
  const found = [...text.matchAll(WORD)].map((m) => ({ start: m.index!, end: m.index! + m[0].length, norm: normalizeWord(m[0]) }));
  if (found.length === 0) return text.replace(SLASHES, ' ');
  let out = '';
  let cursor = 0;
  let i = 0;
  while (i < found.length) {
    // The words that follow this one with only spaces or a hyphen between them
    const run: string[] = [found[i].norm];
    for (let j = i + 1; j < found.length && run.length < 6 && JOINER.test(text.slice(found[j - 1].end, found[j].start)); j++) run.push(found[j].norm);
    const hit = arabicNumber(run, 0) ?? englishNumber(run, 0);
    if (!hit) {
      i += 1;
      continue;
    }
    const [value, used] = hit;
    out += text.slice(cursor, found[i].start) + String(value);
    cursor = found[i + used - 1].end;
    i += used;
  }
  return (out + text.slice(cursor)).replace(SLASHES, ' ');
}

// tenant-safe: the runtime's collators
const collators = new Map<string, Intl.Collator>();
function collator(locale: string): Intl.Collator {
  let c = collators.get(locale);
  if (!c) {
    c = new Intl.Collator(locale === 'ar' ? 'ar' : locale === 'mixed' ? ['ar', 'en'] : 'en', { numeric: true, sensitivity: 'base', ignorePunctuation: locale === 'mixed' });
    collators.set(locale, c);
  }
  return c;
}

/**
 * Compares two keys made by naturalTitleKey(). `mixed` is the playlist order:
 * Arabic and English titles in one list, Arabic script first, punctuation
 * ignored, the same for every viewer.
 */
export function compareTitleKeys(a: string, b: string, locale: 'en' | 'ar' | 'mixed' = 'en'): number {
  return collator(locale).compare(a, b);
}

/**
 * Natural title order: "Lesson 2" before "Lesson 10", «الثاني» before
 * «العاشر», ٢ = 2, letters compared the way the language sorts them.
 */
export function compareTitles(a: string, b: string, locale: 'en' | 'ar' | 'mixed' = 'en'): number {
  return compareTitleKeys(naturalTitleKey(a), naturalTitleKey(b), locale);
}
