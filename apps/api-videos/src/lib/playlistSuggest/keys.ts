/**
 * Suggested playlists (wiki AUN-PLAYLIST-SUGGEST): the keys one video contributes to its channel's
 * groups. Pure: no I/O, so the write hook computes them from the object it just wrote.
 *
 * - `s:<pattern>` a numbered series: the normalized title with one number left open (`#`), and that
 *   number. A title with several numbers gives one key per position; grouping keeps the position
 *   most videos share (as next.ts does). Numbers compare as integers (lib/series.ts).
 * - `t:<segment>` a title segment shared by other videos (text between separators), numbers removed.
 * - `g:<tag>` a tag.
 * - the season and episode keys of seasons.ts (D21).
 */
import { normalizeTitle, parseTitle } from '../series';
import { episodeKeys } from './seasons';

export interface SuggestKey {
  key: string;
  num: number | null;
}

/** Arabic ordinal words (normalized by normalizeTitle: alef forms → ا, ى → ي, no marks) → numbers. */
const AR_ORDINALS: Record<string, number> = {};
const AR_UNITS: [number, string[]][] = [
  [1, ['اول', 'اولي', 'حادي', 'حاديه', 'حادية']],
  [2, ['ثاني', 'ثانيه', 'ثانية']],
  [3, ['ثالث', 'ثالثه', 'ثالثة']],
  [4, ['رابع', 'رابعه', 'رابعة']],
  [5, ['خامس', 'خامسه', 'خامسة']],
  [6, ['سادس', 'سادسه', 'سادسة']],
  [7, ['سابع', 'سابعه', 'سابعة']],
  [8, ['ثامن', 'ثامنه', 'ثامنة']],
  [9, ['تاسع', 'تاسعه', 'تاسعة']],
  [10, ['عاشر', 'عاشره', 'عاشرة']],
];
for (const [n, words] of AR_UNITS) for (const w of words) AR_ORDINALS[w] = n;
const AR_TENS = new Set(['عشر', 'عشره', 'عشرة']);
const AR_TWENTY = new Set(['عشرون', 'عشرين']);

const EN_ORDINALS: Record<string, number> = Object.fromEntries([
  'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth',
  'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth',
  'nineteenth', 'twentieth',
].map((w, i) => [w, i + 1]));
const EN_CARDINALS: Record<string, number> = Object.fromEntries([
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty',
].map((w, i) => [w, i + 1]));
/** A cardinal word is a series number only after one of these ("Part One"), never on its own ("One Ummah"). */
const EN_SERIES_WORDS = new Set(['part', 'episode', 'ep', 'lesson', 'lecture', 'chapter', 'session', 'day', 'volume', 'vol', 'class', 'juz', 'season']);

function stripArticle(word: string): string {
  return word.length > 3 && word.startsWith('ال') ? word.slice(2) : word;
}

/** Number words → digits, on a title already through normalizeTitle (D3). */
export function numberWordsToDigits(normalized: string): string {
  const words = normalized.split(' ').filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const bare = stripArticle(word);
    const unit = AR_ORDINALS[bare];
    if (unit !== undefined) {
      const next = words[i + 1] ? stripArticle(words[i + 1]) : '';
      // «الحادي عشر» … «التاسع عشر»
      if (unit < 10 && AR_TENS.has(next)) { out.push(String(10 + unit)); i++; continue; }
      out.push(String(unit));
      continue;
    }
    if (AR_TWENTY.has(bare) && word.startsWith('ال')) { out.push('20'); continue; }
    if (EN_ORDINALS[word] !== undefined) { out.push(String(EN_ORDINALS[word])); continue; }
    if (EN_CARDINALS[word] !== undefined && i > 0 && EN_SERIES_WORDS.has(words[i - 1])) { out.push(String(EN_CARDINALS[word])); continue; }
    out.push(word);
  }
  return out.join(' ');
}

const PLAIN_MAX = 2000;
// tenant-safe: a text and its normalized form, the same for everyone
const plain = new Map<string, string>();
/** Normalized with number words as digits. One title is read part by part in several ways: each text is worked out once. */
function plainText(text: string): string {
  let out = plain.get(text);
  if (out === undefined) {
    if (plain.size >= PLAIN_MAX) plain.clear();
    plain.set(text, out = numberWordsToDigits(normalizeTitle(text)));
  }
  return out;
}

/** The Arabic article is left off every word of a pattern, so «درس ٣» and «الدرس ٤» share one. */
export function patternText(text: string): string {
  return text.split(' ').map(stripArticle).join(' ');
}

const LETTERS = /\p{L}/gu;
export function letterCount(text: string): number {
  return text.match(LETTERS)?.length ?? 0;
}

/** Numbers above this are ids or codes, not lesson numbers. */
const MAX_SERIES_NUMBER = 9999;

/** `s:` keys of one title (D1, D3). */
export function seriesKeys(title: string): SuggestKey[] {
  const parsed = parseTitle(plainText(title));
  if (parsed.nums.length === 0) return [];
  const keys: SuggestKey[] = [];
  for (let k = 0; k < parsed.nums.length; k++) {
    if (parsed.nums[k] > MAX_SERIES_NUMBER) continue;
    let key = patternText(parsed.texts[0]);
    parsed.nums.forEach((n, i) => {
      key += (i === k ? '#' : String(n)) + patternText(parsed.texts[i + 1]);
    });
    key = key.replace(/\s+/g, ' ').trim();
    // A title that is only a number ("12") is not a series name
    if (letterCount(key) < 2) continue;
    keys.push({ key: 's:' + key, num: parsed.nums[k] });
  }
  return keys;
}

/**
 * `s:` keys of a title's numbered part (D18, owner 2026-12-15): `s:<series part> | <numbered part with #>`.
 * «أبجديات الثقافة للجيل ｜ البخاري ｜ شخصيات وقدوات ٢» and «… ｜ الزبير بن العوام ｜ شخصيات وقدوات ٥» share
 * one, though the name between differs; whole-title keys (seriesKeys) still come first when grouping,
 * so seasons with a subtitle («… ｜ السيرة النبوية ｜ الحلقة ٣») keep their own series.
 */
export function segmentSeriesKeys(title: string): SuggestKey[] {
  const parts = seriesParts(title);
  if (parts.length < 2) return [];
  const head = segmentText(parts[0].text);
  if (!head) return [];
  const keys: SuggestKey[] = [];
  for (let k = 1; k < parts.length; k++) {
    const pattern = numberedPartPattern(parts[k].text);
    if (pattern) keys.push({ key: 's:' + head + SEASON_JOIN + pattern.text, num: pattern.num });
  }
  return keys;
}

/** A title part with exactly one number: its text with the number left open (`شخصيات #`), and the number. */
export function numberedPartPattern(part: string): { text: string; num: number } | null {
  const parsed = parseTitle(plainText(part));
  if (parsed.nums.length !== 1 || parsed.nums[0] > MAX_SERIES_NUMBER) return null;
  const text = (patternText(parsed.texts[0]) + '#' + patternText(parsed.texts[1])).replace(/\s+/g, ' ').trim();
  return letterCount(text) >= 2 ? { text, num: parsed.nums[0] } : null;
}

/**
 * A title's parts for series keys: a part that is only a number («العلوم الإسلامية (١)», «Part [2]»)
 * belongs to the part before it.
 */
export function seriesParts(title: string): { text: string; after: string }[] {
  const out: { text: string; after: string }[] = [];
  for (const part of titlePartsWithSeparators(title)) {
    const prev = out[out.length - 1];
    if (prev && letterCount(part.text) === 0 && /\p{N}/u.test(part.text)) {
      prev.text = prev.text + prev.after + part.text;
      prev.after = part.after;
    } else {
      out.push({ ...part });
    }
  }
  return out;
}

/** An opening bracket between two parts gets its closing one after the second. */
export const CLOSING: Record<string, string> = { '«': '»', '(': ')', '[': ']', '【': '】' };

/** Separators between a title's parts ("Tafsir Al-Kahf | Sheikh X", «شرح الأربعين – الحديث ٣»). Not a bare "-", which joins names. */
const SEGMENT_SPLIT = /\s[-–—]\s|[|｜│¦:：·•/«»()[\]【】]|\s[–—]|[–—]\s/u;

/**
 * Between the two parts of a season key: `t:<series> | <subtitle>`. segmentText never returns a "|",
 * so a key with it is always a season key.
 */
export const SEASON_JOIN = ' | ';

/**
 * `t:` keys of one title (D5): each part of a title with separators, numbers left out; and, when the
 * title has two named parts, its season: the first two together (D17, owner 2026-12-15: «أبجديات
 * الثقافة ｜ النبي ﷺ في مكة» and «أبجديات الثقافة ｜ السيرة النبوية» are two playlists, not one).
 */
export function segmentKeys(title: string): SuggestKey[] {
  const parts = title.split(SEGMENT_SPLIT).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return [];
  const keys: SuggestKey[] = [];
  for (const part of parts) {
    const text = segmentText(part);
    if (text) keys.push({ key: 't:' + text, num: null });
  }
  const season = seasonText(title);
  if (season) keys.push({ key: 't:' + season, num: null });
  return keys;
}

/** The season of a title (D17): its first two named parts as `<series> | <subtitle>`, else null. */
export function seasonText(title: string): string | null {
  const named = title.split(SEGMENT_SPLIT).map((p) => segmentText(p.trim())).filter((t): t is string => !!t);
  return named.length >= 2 && named[0] !== named[1] ? named[0] + SEASON_JOIN + named[1] : null;
}

/** What a playlist's title names (D17): its season when it has one, else its whole title. */
export function playlistNameText(title: string): string | null {
  return seasonText(title) ?? segmentText(title);
}

/**
 * The parts of a title with the separator text that follows each one, as written (spaces included),
 * so a draft can join two parts the way the creator did.
 */
export function titlePartsWithSeparators(title: string): { text: string; after: string }[] {
  const out: { text: string; after: string }[] = [];
  const split = new RegExp(SEGMENT_SPLIT.source, 'gu');
  let gap = '';
  let last = 0;
  const piece = (raw: string, sep: string) => {
    const text = raw.trim();
    if (!text) { gap += raw + sep; return; }
    const lead = raw.slice(0, raw.length - raw.trimStart().length);
    if (out.length) out[out.length - 1].after = gap + lead;
    out.push({ text, after: '' });
    gap = raw.slice(raw.trimEnd().length) + sep;
  };
  for (const m of title.matchAll(split)) {
    piece(title.slice(last, m.index), m[0]);
    last = (m.index ?? 0) + m[0].length;
  }
  piece(title.slice(last), '');
  return out;
}

/** The key text of one title part: normalized, numbers and the Arabic article left out; null when too short (D5). */
export function segmentText(part: string): string | null {
  const text = plainText(part).replace(/\d+/g, ' ').replace(/\s+/g, ' ').trim();
  const words = text.split(' ').filter((w) => letterCount(w) > 0);
  if (words.length < 2 || letterCount(text) < 6) return null;
  return words.map(stripArticle).join(' ');
}

/** Splits a title into its parts (the same separators as the keys). */
export function titleSegments(title: string): string[] {
  return title.split(SEGMENT_SPLIT).map((p) => p.trim()).filter(Boolean);
}

/** `g:` key of one tag (D5). */
export function tagKey(tag: string): SuggestKey | null {
  const text = normalizeTitle(tag);
  return letterCount(text) >= 3 ? { key: 'g:' + text, num: null } : null;
}

export interface KeySource {
  titles: string[];
  tags?: string[];
}

/** Every key of a video: each title (default and each translation, D4) and each tag, once. */
export function videoKeys(source: KeySource): SuggestKey[] {
  const byKey = new Map<string, number | null>();
  const add = (k: SuggestKey) => {
    const existing = byKey.get(k.key);
    // The same pattern in two languages: keep the lower number (they normally agree)
    if (existing === undefined || (k.num !== null && (existing === null || k.num < existing))) byKey.set(k.key, k.num);
  };
  for (const title of new Set(source.titles.filter((t) => typeof t === 'string' && t.trim()))) {
    seriesKeys(title).forEach(add);
    segmentSeriesKeys(title).forEach(add);
    segmentKeys(title).forEach(add);
    episodeKeys(title).forEach(add);
  }
  for (const tag of new Set((source.tags ?? []).filter((t) => typeof t === 'string'))) {
    const k = tagKey(tag);
    if (k) add(k);
  }
  return [...byKey].map(([key, num]) => ({ key, num }));
}

/** Words that announce a number in a series title (left over once the number is taken out). */
const NUMBERING_WORDS = [
  'lesson', 'lessons', 'episode', 'ep', 'part', 'pt', 'lecture', 'session', 'class', 'chapter', 'no', 'number', 'day', 'night',
  'الدرس', 'درس', 'الحلقة', 'حلقة', 'الجزء', 'جزء', 'المحاضرة', 'محاضرة', 'المجلس', 'مجلس', 'الفصل', 'فصل', 'رقم', 'اليوم', 'الليلة',
].join('|');

/**
 * The title draft of a series (D12): `title` with the occurrence of `num` taken out (a digit run of
 * that value in any script, or its number word), spaces and dangling separators tidied.
 */
export function titleWithoutNumber(title: string, num: number): string {
  const digits = /[0-9٠-٩۰-۹]+/g;
  let removed = false;
  let out = title.replace(digits, (run) => {
    if (removed) return run;
    const value = parseInt(run.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0)), 10);
    if (value !== num) return run;
    removed = true;
    return '';
  });
  if (!removed) {
    // A number word: drop the first word that normalizes to the number
    const words = out.split(/(\s+)/);
    // Punctuation around a word stays ("الأولى:" leaves ":")
    const core = (w: string) => /^(\P{L}*)(.*?)(\P{L}*)$/u.exec(w) as RegExpExecArray;
    for (let i = 0; i < words.length && !removed; i++) {
      if (!words[i].trim()) continue;
      const [, lead, body, trail] = core(words[i]);
      const one = numberWordsToDigits(normalizeTitle(body));
      const next = i + 2 < words.length ? core(words[i + 2]) : null;
      const pair = next ? numberWordsToDigits(normalizeTitle(body + ' ' + next[2])) : '';
      // «الحادي عشر»: two words, never a word and the separator after it
      if (next?.[2] && pair === String(num)) { words.splice(i, 3, lead + next[3]); removed = true; }
      else if (one === String(num)) { words[i] = lead + trail; removed = true; }
    }
    out = words.join('');
  }
  const tidy = (t: string) => t
    .replace(/\s+/g, ' ')
    .replace(/\s+([,،:.])/g, '$1')
    .replace(/^[\s\-–—|｜│:،,#.]+|[\s\-–—|｜│:،,#.]+$/g, '')
    .trim();
  out = tidy(out);
  // The numbering word the number belonged to, left at an end beside a separator ("Fiqh — Lesson",
  // «الدرس: الطهارة»), goes too, as long as a name with letters remains
  const end = new RegExp(`\\s*[-–—|｜│:،,]\\s*(?:${NUMBERING_WORDS})$`, 'iu');
  const start = new RegExp(`^(?:${NUMBERING_WORDS})\\s*[-–—|｜│:،,]\\s*`, 'iu');
  // Between two separators («… - الجزء - …») it leaves with one of them
  const middle = new RegExp(`(\\s*[-–—|｜│])\\s*(?:${NUMBERING_WORDS})\\s*(?=[-–—|｜│]\\s*\\P{N}*\\p{L}{2})`, 'iu');
  out = tidy(out.replace(middle, ' '));
  for (const pattern of [end, start]) {
    const trimmed = tidy(out.replace(pattern, ''));
    if (trimmed !== out && /\p{L}{2}/u.test(trimmed)) out = trimmed;
  }
  // So does its abbreviation, with the count of parts: "… ج", "… ج من ٥", "… - P"
  const short = tidy(out.replace(/(?<=[\s(-])(?:ج|pt?)(?:\s*من(?:\s*[0-9٠-٩۰-۹]+)?)?$/iu, ''));
  return /\p{L}{2}/u.test(short) ? short : out;
}
