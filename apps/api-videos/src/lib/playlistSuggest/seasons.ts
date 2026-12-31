/**
 * Suggested playlists: seasons numbered on the series name (wiki AUN-PLAYLIST-SUGGEST D21, owner
 * 2026-12-31). «ويبقى الأثر 4 ｜ 1. name ｜ speaker» says three things: the series, its season and the
 * episode. One title gives the readings below; grouping decides between them on the whole channel's
 * evidence (group.ts). Pure, like keys.ts.
 *
 * - `s:<series> @<season> || #`   an episode of a numbered season
 * - `s:<part> / <part> || #`      an episode with no season: every part before the episode number
 * - `s:# || <part>`               the episode number comes first: one key per other part
 * - `s:<series> # || *`           a number at the end of the first part, and no other episode number:
 *                                 «شرح الزاد 4 ｜ name»; `|| +` when the part comes later: «name - وبعدين (٦)»
 * - `s:<series> ?# || *` (`+`)    the same when the title has another episode number: the number is a season,
 *                                 or the episode when it differs on nearly every video of the channel (headCounts)
 * - `t:<series> @<season>`        a video of a season with no episode number
 *
 * Normalized text holds only letters, digits and spaces, so these marks never come from a title.
 */
import { normalizeTitle } from '../series';
import { CLOSING, letterCount, numberWordsToDigits, patternText, titlePartsWithSeparators, titleWithoutNumber, type SuggestKey } from './keys';

export const SEASON_MARK = ' @';
export const EPISODE_MARK = ' || ';
export const PART_JOIN = ' / ';
const EPISODE = EPISODE_MARK + '#';
/** The key of a series by the number on its own part (headKey). */
export function headKey(series: string, sure: boolean, first: boolean): string {
  return 's:' + series + (sure ? ' #' : ' ?#') + EPISODE_MARK + (first ? '*' : '+');
}
const EPISODE_FIRST = 's:#' + EPISODE_MARK;

/** A higher number on a series name is no season («صحيح البخاري 1204»). */
const MAX_SEASON = 99;

const EPISODE_WORDS = [
  'episode', 'ep', 'lesson', 'lecture', 'part', 'pt', 'p', 'session', 'class', 'day', 'night',
  'حلقة', 'حلقه', 'درس', 'محاضرة', 'محاضره', 'مجلس', 'جزء', 'ج', 'لقاء', 'يوم', 'ليلة', 'ليله', 'خطبة', 'خطبه',
];
/** A number after one of these names a lesson, a hadith, a verse, a page or a year, never a season. */
const NOT_SEASON_WORDS = new Set([
  ...EPISODE_WORDS, 'chapter', 'juz', 'no', 'number', 'hadith', 'ayah', 'verse', 'surah', 'page', 'question', 'year',
  'فصل', 'باب', 'رقم', 'حديث', 'اية', 'ايه', 'سورة', 'سوره', 'صفحة', 'صفحه', 'مسالة', 'مساله', 'سؤال', 'عام', 'سنة', 'سنه',
]);
const EPISODE_LABEL = new RegExp(`(?:^| )(?:ال)?(?:${EPISODE_WORDS.join('|')}) (\\d{1,3})(?= |$)`, 'u');
const SEASON_EPISODE = /(?:^| )s(\d{1,2}) ?(?:e|ep|episode) ?(\d{1,3})(?= |$)/u;
const SEASON_LABELS = [
  /(?:^| )(?:season|(?:ال)?موسم) (\d{1,2})(?= |$)/u,
  /(?:^| )(\d{1,2})(?:st|nd|rd|th)? season(?= |$)/u,
  /(?:^| )s(\d{1,2})(?= |$)/u,
];
/** "7. name", "7) name", "7- name"; not "7.5", "1-5" or "2-day". */
const LEADING_NUMBER = /^[\s([#]*(\d{1,3})\s*(?:[.)\]:،,_]+(?!\d)|[-–—]+(?=\s))/u;
const PIPE = /[|｜│¦]/u;

function isYear(n: number): boolean {
  return (n >= 1300 && n <= 1500) || (n >= 1900 && n <= 2100);
}

interface Part {
  /** As written, and the separator after it */
  raw: string;
  after: string;
  /** Normalized, number words as digits */
  norm: string;
  /** «الموسم الثاني», "Season 2", "S2": the season, and the text before the label */
  season: { n: number; before: string } | null;
  episode: { n: number; how: 'label' | 'leading' | 'inline'; before: string } | null;
}

/** Texts normalized() worked out: a part is read more than once. */
const READ_MAX = 2000;
// tenant-safe: a text and its normalized form, the same for everyone
const read = new Map<string, string>();

/** Normalized, with a number set apart from the Arabic word or part label it touches («اليوم١٥٥», «ج٥من٥», "P1"). */
function normalized(raw: string): string {
  let out = read.get(raw);
  if (out === undefined) {
    if (read.size >= READ_MAX) read.clear();
    read.set(raw, out = numberWordsToDigits(normalizeTitle(raw)
      .replace(/([\u0621-\u064a])(?=\d)|(\d)(?=[\u0621-\u064a])/gu, '$1$2 ')
      .replace(/(^| )(p|pt|ep)(?=\d)/g, '$1$2 ')));
  }
  return out;
}

function readPart(raw: string, after: string): Part {
  const norm = normalized(raw);
  const both = SEASON_EPISODE.exec(norm);
  if (both) {
    const before = norm.slice(0, both.index).trim();
    return { raw, after, norm, season: { n: Number(both[1]), before }, episode: { n: Number(both[2]), how: before ? 'inline' : 'label', before } };
  }
  const label = SEASON_LABELS.map((re) => re.exec(norm)).find((m) => m);
  const season = label ? { n: Number(label[1]), before: norm.slice(0, label.index).trim() } : null;
  let episode: Part['episode'] = null;
  const named = EPISODE_LABEL.exec(norm);
  const digits = raw.normalize('NFKC').replace(/[٠-٩۰-۹]/g, (d) => String(d.charCodeAt(0) & 0xf));
  const leading = LEADING_NUMBER.exec(digits) ?? /^(\d{1,3})$/.exec(norm);
  if (named) {
    const before = norm.slice(0, named.index).trim();
    episode = { n: Number(named[1]), how: before ? 'inline' : 'label', before };
  }
  if (leading && episode?.how !== 'label') episode = { n: Number(leading[1]), how: 'leading', before: '' };
  return { raw, after, norm, season, episode };
}

/**
 * The parts of a title. A part that is only a number belongs to the part before it («السيرة (2)»), unless
 * it stands on its own between pipes or that part already has its number («السيرة 2 - 7 - name»).
 */
function readParts(title: string): Part[] {
  const out: { raw: string; after: string }[] = [];
  for (const { text, after } of titlePartsWithSeparators(title)) {
    const prev = out[out.length - 1];
    if (prev && /^\d+$/.test(normalized(text)) && !PIPE.test(prev.after) && !/\d$/.test(normalized(prev.raw))) {
      const open = [...prev.after].reverse().find((ch) => ch in CLOSING);
      prev.raw += prev.after + text + (open ? CLOSING[open] : '');
      prev.after = after;
    } else {
      out.push({ raw: text, after });
    }
  }
  return out.map((p) => readPart(p.raw, p.after));
}

/** A number at the end of a series name («ويبقى الأثر 4»); years stay part of the name. */
function trailingNumber(text: string): { name: string; n: number; named: boolean; counts: boolean } | null {
  const m = /^(.+) (\d{1,4})$/u.exec(text);
  if (!m || letterCount(m[1]) < 2 || isYear(Number(m[2]))) return null;
  const last = patternText(m[1]).split(' ').pop() as string;
  const named = !NOT_SEASON_WORDS.has(last);
  return { name: m[1], n: Number(m[2]), named, counts: named && Number(m[2]) >= 1 && Number(m[2]) <= MAX_SEASON };
}

interface Reading {
  parts: Part[];
  /** Where the episode number is */
  at: number;
  episode: number | null;
  /** The series part and its season; `label`: the part with the season label, else the number is bare */
  season: { series: string; n: number; part: number; label: number | null } | null;
  /** The parts that end in a bare number */
  heads: { series: string; n: number; part: number }[];
}

function readTitle(title: string): Reading {
  const parts = readParts(title);
  const find = (how: string) => parts.findIndex((p) => p.episode?.how === how);
  const at = [find('label'), find('leading'), find('inline')].find((i) => i >= 0) ?? -1;
  const how = at >= 0 ? parts[at].episode!.how : null;
  const reading: Reading = { parts, at, episode: at >= 0 ? parts[at].episode!.n : null, season: null, heads: [] };
  // The series text of a part: all of it, or what comes before the episode label in the same part
  const seriesText = (i: number) => (i === at ? parts[i].episode!.before : parts[i].norm);

  const label = parts.findIndex((p) => p.season && p.season.n >= 1);
  if (label >= 0) {
    const { n, before } = parts[label].season!;
    const part = letterCount(before) >= 2 ? label
      : [label - 1, label + 1].find((i) => parts[i] && letterCount(seriesText(i)) >= 2) ?? -1;
    if (part >= 0) reading.season = { series: patternText(part === label ? before : seriesText(part)), n, part, label };
    return reading;
  }
  if (parts.length > 1) {
    parts.forEach((p, i) => {
      if (i === at && how !== 'inline') return;
      const found = trailingNumber(seriesText(i));
      // Past the first part, «الحلقة 3» or «الحديث 7» names no series, and only digits count
      if (found && (i === 0 || (found.named && /\p{N}/u.test(p.raw)))) reading.heads.push({ series: patternText(found.name), n: found.n, part: i });
    });
  }
  // A bare number is a season on the part the episode number belongs to, or on the first part
  let candidates: number[];
  if (at < 0) candidates = parts.length > 1 ? [0] : [];
  else if (how === 'inline') candidates = [at];
  else if (at > 0) candidates = [at - 1, 0];
  else candidates = how === 'leading' ? parts.map((_, i) => i).slice(1) : [];
  for (const i of candidates) {
    const found = trailingNumber(seriesText(i));
    // Away from the episode number, «محمد الثاني» is a name: only digits count there
    if (!found?.counts || (i !== at && i !== at - 1 && !/\p{N}/u.test(parts[i].raw))) continue;
    reading.season = { series: patternText(found.name), n: found.n, part: i, label: null };
    break;
  }
  return reading;
}

/** The parts before the episode number, as key texts. */
function prefixTexts(r: Reading): string[] {
  const texts = r.parts.slice(0, r.at).map((p) => p.norm);
  texts.push(r.parts[r.at].episode!.before);
  return texts.filter((t) => letterCount(t) >= 2).map(patternText);
}

/** The season and episode keys of one title. */
export function episodeKeys(title: string): SuggestKey[] {
  const r = readTitle(title);
  const keys: SuggestKey[] = [];
  if (r.season) {
    const name = r.season.series + SEASON_MARK + r.season.n;
    if (r.episode !== null) keys.push({ key: 's:' + name + EPISODE, num: r.episode });
    else if (r.parts.length > 1) keys.push({ key: 't:' + name, num: null });
  } else if (r.episode !== null && r.parts.length > 1) {
    const prefix = prefixTexts(r);
    if (prefix.length) keys.push({ key: 's:' + prefix.join(PART_JOIN) + EPISODE, num: r.episode });
    else {
      r.parts.forEach((p, i) => {
        if (i !== r.at && letterCount(p.norm) >= 2) keys.push({ key: EPISODE_FIRST + patternText(p.norm), num: r.episode });
      });
    }
  }
  for (const h of r.heads) keys.push({ key: headKey(h.series, r.episode === null, h.part === 0), num: h.n });
  return keys;
}

export type EpisodeKey =
  | { type: 'season'; series: string; season: number; episodes: boolean }
  | { type: 'parts'; parts: string[] }
  | { type: 'first'; part: string }
  | { type: 'head'; series: string; sure: boolean; first: boolean };

/** What an episodeKeys key says, or null for any other key. */
export function readEpisodeKey(key: string): EpisodeKey | null {
  const season = /^([st]):(.+) @(\d+)( \|\| #)?$/u.exec(key);
  if (season) return { type: 'season', series: season[2], season: Number(season[3]), episodes: season[1] === 's' };
  if (!key.startsWith('s:') || !key.includes(EPISODE_MARK)) return null;
  if (key.startsWith(EPISODE_FIRST)) return { type: 'first', part: key.slice(EPISODE_FIRST.length) };
  const head = /^s:(.+) (\??)# \|\| ([*+])$/u.exec(key);
  if (head) return { type: 'head', series: head[1], sure: !head[2], first: head[3] === '*' };
  return { type: 'parts', parts: key.slice(2, -EPISODE.length).split(PART_JOIN) };
}

/** Every form of a series' own numbering (headKey), or the key itself. */
export function sameNumbering(key: string): string[] {
  const head = readEpisodeKey(key);
  if (head?.type !== 'head') return [key];
  return [true, false].flatMap((sure) => [true, false].map((first) => headKey(head.series, sure, first)));
}

/** The key of a series' episodes that carry no season number. */
export const unnumberedSeasonKey = (series: string) => 's:' + series + EPISODE;

/** Numbers a series may repeat (re-uploads): one, or this share of its videos. */
const REPEAT_SHARE = 0.2;
/** The same when another number follows it, and from how many videos: seasons repeat theirs. */
const HEAD_DISTINCT_SHARE = 0.9;
const HEAD_MIN = 5;
/** «عودة فلسطين في دقيقة»: the series is back. */
const RETURN_WORDS = ['عودة', 'عوده'];

export function mostlyDistinct(nums: readonly (number | null)[]): boolean {
  return nums.length - new Set(nums).size <= Math.max(1, nums.length * REPEAT_SHARE);
}

/**
 * Whether the number on a series' own part counts its videos rather than its seasons (D21): it does when
 * it differs on nearly every video («فلسطين في دقيقة (٥٥) ｜ name ｜ اليوم ٣٣١»), and is the season when it
 * repeats («ويبقى الأثر 4 ｜ 13. name»). `followed`: some of the titles have another episode number, so
 * a few videos are not enough to tell. A one-word name that never starts a title («… - وبعدين (٦)») must be
 * numbered like a series, from its start without large gaps («iPhone 15, 16, 17» is not).
 */
export function headCounts(series: string, nums: readonly (number | null)[], followed: boolean, first: boolean): boolean {
  if (!first && !series.includes(' ') && new Set(nums).size * 2 < Math.max(...nums.map((n) => n ?? 0))) return false;
  if (!followed) return mostlyDistinct(nums);
  return nums.length >= HEAD_MIN && new Set(nums).size >= nums.length * HEAD_DISTINCT_SHARE;
}

/** Names that differ only in their spaces: «على ما تفرج», «على ماتفرج». */
export const unspaced = (name: string) => name.replace(/ /g, '');
const sameName = (a: string, b: string) => unspaced(a) === unspaced(b);

/** Whether the first part of a title with no number on it names this series, itself or its return. */
export function namesSeries(part: string, series: string): boolean {
  return part === series || RETURN_WORDS.some((w) => part === w + ' ' + series);
}

/** What a playlist's title names (D21): a numbered season, else its parts as `parts` keys join them. */
export function playlistEpisodeName(title: string): { name: string; wholeTitle: boolean } | null {
  const parts = readParts(title);
  const { season } = readTitle(title);
  if (season) return { name: season.series + SEASON_MARK + season.n, wholeTitle: season.label !== null || season.part === 0 };
  for (let i = 0; i < parts.length; i++) {
    const found = trailingNumber(parts[i].norm);
    if (found?.counts) return { name: patternText(found.name) + SEASON_MARK + found.n, wholeTitle: i === 0 };
  }
  const name = parts.map((p) => p.norm).filter((t) => letterCount(t) >= 2).map(patternText).join(PART_JOIN);
  return name ? { name, wholeTitle: false } : null;
}

/** The fewest leading words of `raw` that `accept` takes, so a name stops before its episode label. */
function shortest(raw: string, accept: (part: Part) => boolean): string {
  const words = raw.split(/\s+/);
  for (let i = 1; i <= words.length; i++) {
    const text = words.slice(0, i).join(' ');
    if (accept(readPart(text, ''))) return text.replace(/[\s,،:.\-–—]+$/u, '');
  }
  // "S2E5": the episode is in the same word
  return raw.normalize('NFKC').replace(/(s\d+)\s*(?:episode|ep|e)\s*\d.*$/iu, '$1').trim();
}

function joinParts(a: Part, aText: string, bText: string): string {
  const open = [...a.after].reverse().find((ch) => ch in CLOSING);
  return aText + (a.after || ' ') + bText + (open ? CLOSING[open] : '');
}

/** The name of a group with an episodeKeys key, as the creator wrote it in `title`; null when it isn't there. */
export function episodeDraft(title: string, key: EpisodeKey, num: number | null): string | null {
  const r = readTitle(title);
  const { parts } = r;
  if (key.type === 'season') {
    if (!r.season) return null;
    const { part, label, n } = r.season;
    if (label === null || label === part) {
      return shortest(parts[part].raw, (p) => !p.episode && (p.season ?? trailingNumber(p.norm))?.n === n);
    }
    const labelText = shortest(parts[label].raw, (p) => !p.episode && p.season?.n === n);
    return label > part ? joinParts(parts[part], parts[part].raw, labelText) : joinParts(parts[label], labelText, parts[part].raw);
  }
  if (key.type === 'head') {
    // The series part, wherever this title has it; in another language, its first part
    const own = parts.find((p) => sameName(patternText(trailingNumber(p.norm)?.name ?? ''), key.series)) ?? (r.heads.length ? parts[r.heads[0].part] : null);
    const n = own && trailingNumber(own.norm)?.n;
    return own && n !== null && n !== undefined ? titleWithoutNumber(own.raw, n).replace(/\s*(?:\(\s*\)|\[\s*\]|«\s*»|【\s*】)/gu, '').trim() || null : null;
  }
  if (key.type === 'first') return parts.find((p) => patternText(p.norm) === key.part)?.raw ?? null;
  if (r.at < 0 || num === null) return null;
  const inline = parts[r.at].episode!.before;
  const named = parts.slice(0, r.at).map((p) => ({ part: p, text: p.raw, key: patternText(p.norm) }));
  if (letterCount(inline) >= 2) {
    named.push({ part: parts[r.at], text: shortest(parts[r.at].raw, (p) => p.norm === inline), key: patternText(inline) });
  }
  // Season 1 of a series whose other seasons are numbered: the series' own part
  const own = key.parts.length === 1 ? named.find((p) => p.key === key.parts[0]) : undefined;
  if (own) return own.text;
  return named.length ? named.slice(1).reduce((text, p, i) => joinParts(named[i].part, text, p.text), named[0].text) : null;
}
