/**
 * Suggested playlists (wiki AUN-PLAYLIST-SUGGEST): the keys one video contributes to its channel's
 * groups. Pure: no I/O, so the write hook computes them from the object it just wrote.
 *
 * - `s:<pattern>` a numbered series: the normalized title with one number left open (`#`), and that
 *   number. A title with several numbers gives one key per position; grouping keeps the position
 *   most videos share (as findSeriesNext does). Numbers compare as integers (lib/series.ts).
 * - `t:<segment>` a title segment shared by other videos (text between separators), numbers removed.
 * - `g:<tag>` a tag.
 */
import { normalizeTitle, parseTitle } from '../series';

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
const EN_SERIES_WORDS = new Set(['part', 'episode', 'ep', 'lesson', 'lecture', 'chapter', 'session', 'day', 'volume', 'vol', 'class', 'juz']);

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

/** The Arabic article is left off every word of a pattern, so «درس ٣» and «الدرس ٤» share one. */
function patternText(text: string): string {
  return text.split(' ').map(stripArticle).join(' ');
}

const LETTERS = /\p{L}/gu;
function letterCount(text: string): number {
  return text.match(LETTERS)?.length ?? 0;
}

/** Numbers above this are ids or codes, not lesson numbers. */
const MAX_SERIES_NUMBER = 9999;

/** `s:` keys of one title (D1, D3). */
export function seriesKeys(title: string): SuggestKey[] {
  const parsed = parseTitle(numberWordsToDigits(normalizeTitle(title)));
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

/** Separators between a title's parts ("Tafsir Al-Kahf | Sheikh X", «شرح الأربعين – الحديث ٣»). Not a bare "-", which joins names. */
const SEGMENT_SPLIT = /\s[-–—]\s|[|｜:：·•/«»()[\]【】]|\s[–—]|[–—]\s/u;

/** `t:` keys of one title (D5): each part of a title with separators, numbers left out. */
export function segmentKeys(title: string): SuggestKey[] {
  const parts = title.split(SEGMENT_SPLIT).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return [];
  const keys: SuggestKey[] = [];
  for (const part of parts) {
    const text = segmentText(part);
    if (text) keys.push({ key: 't:' + text, num: null });
  }
  return keys;
}

/** The key text of one title part: normalized, numbers and the Arabic article left out; null when too short (D5). */
export function segmentText(part: string): string | null {
  const text = numberWordsToDigits(normalizeTitle(part)).replace(/\d+/g, ' ').replace(/\s+/g, ' ').trim();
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
    segmentKeys(title).forEach(add);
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
      if (next && pair === String(num)) { words.splice(i, 3, lead + next[3]); removed = true; }
      else if (one === String(num)) { words[i] = lead + trail; removed = true; }
    }
    out = words.join('');
  }
  const tidy = (t: string) => t
    .replace(/\s+/g, ' ')
    .replace(/\s+([,،:|.])/g, '$1')
    .replace(/^[\s\-–—|:،,#.]+|[\s\-–—|:،,#.]+$/g, '')
    .trim();
  out = tidy(out);
  // The numbering word the number belonged to, left at an end beside a separator ("Fiqh — Lesson",
  // «الدرس: الطهارة»), goes too, as long as a name with letters remains
  const end = new RegExp(`\\s*[-–—|:،,]\\s*(?:${NUMBERING_WORDS})$`, 'iu');
  const start = new RegExp(`^(?:${NUMBERING_WORDS})\\s*[-–—|:،,]\\s*`, 'iu');
  for (const pattern of [end, start]) {
    const trimmed = tidy(out.replace(pattern, ''));
    if (trimmed !== out && /\p{L}{2}/u.test(trimmed)) out = trimmed;
  }
  return out;
}
