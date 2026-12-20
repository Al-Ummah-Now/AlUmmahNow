/**
 * Bulk rename and bulk text edits: one pure engine shared by the upload
 * queue ("Set for all": titles of files that become videos) and Studio's
 * bulk edit of existing videos, and by api-videos (description edits).
 *
 * Titles are bilingual. Each language field is renamed on its own: a rule
 * runs once per chosen language and reads only that language's values, so an
 * English title never leaks into the Arabic field or the other way round.
 *
 * Nothing is normalized behind the user's back: no Unicode normalization,
 * no trimming, no diacritic stripping, no digit conversion unless asked.
 */
import { formatDate, parseDigits } from './locale-format';

export type TitleLanguage = 'en' | 'ar';
export const TITLE_LANGUAGES: readonly TitleLanguage[] = ['en', 'ar'];

/** Longest video title, in characters (code points). */
export const VIDEO_TITLE_MAX = 100;
/** Longest video description, in characters (code points). */
export const VIDEO_DESCRIPTION_MAX = 5000;

export type DigitStyle = 'latin' | 'arabic-indic';
export type CaseMode = 'upper' | 'lower' | 'title' | 'sentence';

export interface PatternRule {
  kind: 'pattern';
  /** Tokens: {n} {filename} {title} {date} {channel} */
  pattern: string;
  /** First number for {n} (default 1) */
  start?: number;
  /** Added per row (default 1) */
  step?: number;
  /** Minimum digits for {n}, zero padded (default 1 = no padding) */
  pad?: number;
}

export interface ReplaceRule {
  kind: 'replace';
  find: string;
  replace: string;
  ignoreCase?: boolean;
}

export interface AffixRule {
  kind: 'affix';
  prefix?: string;
  suffix?: string;
}

export interface CaseRule {
  kind: 'case';
  mode: CaseMode;
}

export interface RemoveExtensionRule {
  kind: 'remove-extension';
}

/** Reviewed translations from the other language, per subject id; a subject without one keeps its text. */
export interface TranslateRule {
  kind: 'translate';
  texts: ReadonlyMap<string, string>;
}

/**
 * Text typed into the wrong language's field: each field takes the other one's text. Give it to both
 * languages, so what leaves one field is always in the other.
 */
export interface SwapRule {
  kind: 'swap';
}

export type RenameRule = PatternRule | ReplaceRule | AffixRule | CaseRule | RemoveExtensionRule | TranslateRule | SwapRule;

/** One video, or one queued file, to rename. */
export interface RenameSubject {
  id: string;
  /** Current title per language ('' or missing: that field is empty) */
  title: Partial<Record<TitleLanguage, string>>;
  /** Original file name, with its extension (queued files; videos that kept it) */
  filename?: string;
  /** Upload or recording date (ISO string or Date) */
  date?: string | Date | null;
  /** Channel name per language */
  channel?: Partial<Record<TitleLanguage, string>>;
  /** For ordering (bulk-order.ts): position in the creator's list, dates, length in seconds */
  listIndex?: number;
  uploadedAt?: string | Date | null;
  publishedAt?: string | Date | null;
  duration?: number | null;
  /** Only these languages have a row (a translated video that is not in the selection) */
  only?: readonly TitleLanguage[];
}

export interface RenameOptions {
  /** The rule for every chosen language (unless `rules` gives that language its own) */
  rule: RenameRule;
  /**
   * A rule per language: English and Arabic changed in one pass to different
   * values ("Lesson {n}" / "الدرس {n}"). A video gets the same {n} in both.
   */
  rules?: Partial<Record<TitleLanguage, RenameRule>>;
  /** Which title fields change; the others are left alone */
  languages: TitleLanguage[];
  /** Digits for {n} and {date} in the Arabic field. English always uses Latin digits. */
  arabicDigits?: DigitStyle;
  /** Rows the user left out: unchanged and not numbered */
  excluded?: ReadonlySet<string> | readonly string[];
  maxLength?: number;
}

export type RenameProblem = 'empty' | 'too_long' | 'duplicate';

export interface RenameRow {
  id: string;
  language: TitleLanguage;
  before: string;
  after: string;
  excluded: boolean;
  changed: boolean;
  problems: RenameProblem[];
  /**
   * Left as it is for this language: the pattern uses {title} and this
   * language has no title (renaming it would give "Series 3: " with nothing
   * after the colon). The video still takes its number.
   */
  skipped?: 'no_title';
  /** The current text is clearly in the other language: it belongs in the other field */
  wrongField?: true;
}

/** Problems that stop a row from being applied (a duplicate is only a warning). */
export const BLOCKING_PROBLEMS: readonly RenameProblem[] = ['empty', 'too_long'];

const ARABIC_INDIC = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];

/** Characters (code points), the way limits are counted. */
export function charCount(text: string): number {
  return Array.from(text).length;
}

/** Arabic numerals 0–9 → Eastern Arabic (Hindi) numerals ٠–٩. Other characters are kept. */
export function toArabicIndicDigits(text: string): string {
  return text.replace(/[0-9]/g, (d) => ARABIC_INDIC[Number(d)]);
}

/** "Lesson 03.final.mp4" → "Lesson 03.final" (only the last extension) */
export function stripExtension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot > 0 ? filename.slice(0, dot) : filename;
}

/** Video and audio file extensions removed by the "Remove file extension" rule. */
export const TITLE_FILE_EXTENSIONS = [
  'mp4', 'mkv', 'mov', 'avi', 'webm', 'm4v', 'wmv', 'flv', 'mpg', 'mpeg', 'ts', '3gp',
  'mp3', 'm4a', 'wav', 'aac', 'ogg', 'opus', 'flac', 'wma',
] as const;

const TITLE_FILE_EXTENSION_SET: ReadonlySet<string> = new Set(TITLE_FILE_EXTENSIONS);

/**
 * Removes trailing known video/audio file extensions (case-insensitive,
 * including repeated known extensions like ".mp4.mp4") and optional spaces
 * immediately around them. Leaves dots inside text ("Vol. 2", "1.5", "ج. ١"),
 * unknown suffixes, and extension-only strings (".mp4") untouched.
 */
export function removeFileExtension(title: string): string {
  let end = title.length;
  while (end > 0) {
    let extEnd = end;
    while (extEnd > 0 && /\s/.test(title[extEnd - 1])) extEnd--;
    const dot = title.lastIndexOf('.', extEnd - 1);
    if (dot < 0) break;
    const ext = title.slice(dot + 1, extEnd).toLowerCase();
    if (!TITLE_FILE_EXTENSION_SET.has(ext)) break;
    let beforeDot = dot;
    while (beforeDot > 0 && /\s/.test(title[beforeDot - 1])) beforeDot--;
    // Never turn an extension-only string (".mp4", ".mp4.mp4") into an empty title
    if (beforeDot === 0) return title;
    end = beforeDot;
  }
  return end === title.length ? title : title.slice(0, end);
}

/** {n} for the row at `index` among the included rows. */
export function formatRenameNumber(index: number, rule: Pick<PatternRule, 'start' | 'step' | 'pad'>, digits: DigitStyle = 'latin'): string {
  const start = Number.isFinite(rule.start) ? Math.trunc(rule.start as number) : 1;
  const step = Number.isFinite(rule.step) ? Math.trunc(rule.step as number) : 1;
  const pad = Math.min(Math.max(Math.trunc(rule.pad ?? 1), 1), 9);
  const value = start + index * step;
  const sign = value < 0 ? '-' : '';
  const text = sign + String(Math.abs(value)).padStart(pad, '0');
  return digits === 'arabic-indic' ? toArabicIndicDigits(text) : text;
}

/**
 * {date} in the field's language. Digits follow the choice explicitly
 * (Intl's default numbering for 'ar' differs between runtimes).
 */
export function formatTokenDate(date: string | Date | null | undefined, language: TitleLanguage, digits: DigitStyle = 'latin'): string {
  if (!date) return '';
  const value = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(value.getTime())) return '';
  try {
    const text = formatDate(language === 'ar' ? 'ar' : 'en-GB', value, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    // The creator picks the digits for their titles: Arabic with 0–9 when they chose so.
    return language === 'ar' && digits !== 'arabic-indic' ? parseDigits(text) : text;
  } catch {
    return value.toISOString().slice(0, 10);
  }
}

const TOKEN = /\{(n|filename|title|date|channel)\}/g;

/** Marks where a token came out empty (removed by tidyEmptyTokens). */
const EMPTY = '\u0000';
/** Separator characters a vanished token takes with it. */
const SEP = '[\\s\\-\u2013\u2014:|\u00b7\u2022,\u060c/_.]*';
const AROUND_EMPTY = new RegExp(`(${SEP})${EMPTY}(${SEP})`, 'gu');

/**
 * Removes the tokens that came out empty with the separators left around
 * them: "Lesson 1 – {filename}" without a file name is "Lesson 1", not
 * "Lesson 1 – "; "A – {channel} – B" is "A – B"; empty brackets go too.
 * Text the creator typed is never touched.
 */
export function tidyEmptyTokens(text: string): string {
  if (!text.includes(EMPTY)) return text;
  let out = text.replace(AROUND_EMPTY, (_m, left: string, right: string, offset: number, whole: string) => {
    const atStart = offset === 0;
    const atEnd = offset + _m.length === whole.length;
    if (atStart || atEnd) return '';
    // Between two pieces of text: keep one separator (the more telling of the two)
    const keep = right.trim() ? right : left.trim() ? left : left || right;
    return keep || ' ';
  });
  out = out.replace(/\(\s*\)|\[\s*\]|\{\s*\}|«\s*»|"\s*"/gu, '').replace(/ {2,}/g, ' ');
  return out.replace(new RegExp(EMPTY, 'g'), '').trim();
}

function applyPattern(rule: PatternRule, subject: RenameSubject, language: TitleLanguage, index: number, digits: DigitStyle): string {
  const filled = rule.pattern.replace(TOKEN, (_match, token: string) => {
    const value = tokenValue(token, rule, subject, language, index, digits);
    return value === '' ? EMPTY : value;
  });
  return tidyEmptyTokens(filled);
}

function tokenValue(token: string, rule: PatternRule, subject: RenameSubject, language: TitleLanguage, index: number, digits: DigitStyle): string {
  {
    switch (token) {
      case 'n':
        return formatRenameNumber(index, rule, digits);
      case 'filename':
        return subject.filename ? stripExtension(subject.filename) : '';
      case 'title':
        return subject.title[language] ?? '';
      case 'date':
        return formatTokenDate(subject.date, language, digits);
      case 'channel':
        return subject.channel?.[language] ?? '';
      default:
        return '';
    }
  }
}

/** Whether a rule needs this language's current title to say anything. */
export function needsTitle(rule: RenameRule): boolean {
  return (rule.kind === 'pattern' && rule.pattern.includes('{title}')) || rule.kind === 'remove-extension';
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Plain-text find and replace (every occurrence); `$` in the replacement is literal. */
export function replaceText(text: string, find: string, replacement: string, ignoreCase = false): string {
  if (!find) return text;
  const pattern = new RegExp(escapeRegExp(find), ignoreCase ? 'giu' : 'gu');
  return text.replace(pattern, () => replacement);
}

/** Case change. Scripts without case (Arabic) come back unchanged. */
export function changeCase(text: string, mode: CaseMode, language: TitleLanguage): string {
  const locale = language === 'ar' ? 'ar' : 'en';
  switch (mode) {
    case 'upper':
      return text.toLocaleUpperCase(locale);
    case 'lower':
      return text.toLocaleLowerCase(locale);
    case 'title':
      return text.replace(/(^|\s)(\p{L})(\S*)/gu, (_m, space: string, first: string, rest: string) =>
        space + first.toLocaleUpperCase(locale) + rest.toLocaleLowerCase(locale));
    case 'sentence': {
      const lower = text.toLocaleLowerCase(locale);
      return lower.replace(/\p{L}/u, (first) => first.toLocaleUpperCase(locale));
    }
    default:
      return text;
  }
}

/** One title through one rule. `index` numbers the included rows from 0. */
export function renameOne(subject: RenameSubject, language: TitleLanguage, rule: RenameRule, index: number, digits: DigitStyle = 'latin'): string {
  const current = subject.title[language] ?? '';
  switch (rule.kind) {
    case 'pattern':
      return applyPattern(rule, subject, language, index, digits);
    case 'replace':
      return replaceText(current, rule.find, rule.replace, rule.ignoreCase);
    case 'affix':
      return `${rule.prefix ?? ''}${current}${rule.suffix ?? ''}`;
    case 'case':
      return changeCase(current, rule.mode, language);
    case 'remove-extension':
      return removeFileExtension(current);
    case 'translate':
      return rule.texts.get(subject.id) ?? current;
    case 'swap':
      return subject.title[language === 'en' ? 'ar' : 'en'] ?? '';
    default:
      return current;
  }
}

/** A text's script when it is clear: letters that are nearly all Arabic, or none of them. Links don't count. */
function clearScript(text: string): TitleLanguage | null {
  const words = text.split(/\s/).filter((w) => !w.includes('://') && !w.includes('@') && !w.startsWith('www.')).join(' ');
  const letters = (words.match(/\p{L}/gu) ?? []).length;
  const arabic = (words.match(/\p{Script=Arabic}/gu) ?? []).filter((c) => /\p{L}/u.test(c)).length;
  if (letters < 2) return null;
  if (arabic / letters >= 0.8) return 'ar';
  return arabic === 0 && /\p{Script=Latin}/u.test(words) ? 'en' : null;
}

/**
 * Whether the texts are clearly in each other's field: Arabic in the English one or the reverse, and
 * the other field empty or wrong too. Two texts in the same language, or a mixed one, are not.
 */
export function inWrongField(texts: Partial<Record<TitleLanguage, string>>): boolean {
  const en = (texts.en ?? '').trim();
  const ar = (texts.ar ?? '').trim();
  if (!en && !ar) return false;
  return (!en || clearScript(en) === 'ar') && (!ar || clearScript(ar) === 'en');
}

/**
 * The two language fields of a title or description, as the edit forms show them: the base text is the
 * English one, unless there is no English and it only repeats the Arabic.
 */
export function languageFields(base: string | null | undefined, localized: Partial<Record<string, string>> | null | undefined): Record<TitleLanguage, string> {
  const ar = localized?.ar ?? '';
  return { en: localized?.en || (base && base !== ar ? base : ''), ar };
}

/** Duplicate check key: the same text ignoring case and surrounding spaces (nothing else). */
function duplicateKey(text: string, language: TitleLanguage): string {
  return text.trim().toLocaleLowerCase(language);
}

/**
 * The preview table: one row per subject and chosen language, in the order
 * given, with the new title and its problems. Excluded rows keep their title
 * and take no number.
 */
export function previewRename(subjects: readonly RenameSubject[], options: RenameOptions): RenameRow[] {
  const excluded = new Set(options.excluded ?? []);
  const max = options.maxLength ?? VIDEO_TITLE_MAX;
  const rows: RenameRow[] = [];
  const swapped = new Set<RenameRow>();
  const waiting = new Set<RenameRow>();
  for (const language of TITLE_LANGUAGES) {
    if (!options.languages.includes(language)) continue;
    const digits: DigitStyle = language === 'ar' ? options.arabicDigits ?? 'latin' : 'latin';
    const rule = options.rules?.[language] ?? options.rule;
    // Every language counts the same included videos in the same order: one {n} per video
    let index = 0;
    for (const subject of subjects) {
      if (subject.only && !subject.only.includes(language)) continue;
      const before = subject.title[language] ?? '';
      const wrongField = rule.kind === 'swap' && before.trim() !== '' && inWrongField(subject.title) ? { wrongField: true as const } : {};
      const isExcluded = excluded.has(subject.id);
      if (isExcluded) {
        rows.push({ id: subject.id, language, before, after: before, excluded: true, changed: false, problems: [], ...wrongField });
        continue;
      }
      // A {title} pattern with no title in this language: left as it is (the video keeps its number)
      if (needsTitle(rule) && before.trim() === '') {
        index++;
        rows.push({ id: subject.id, language, before, after: before, excluded: false, changed: false, problems: [], skipped: 'no_title' });
        continue;
      }
      const after = renameOne(subject, language, rule, index++, digits);
      rows.push({ id: subject.id, language, before, after, excluded: false, changed: after !== before, problems: [], ...wrongField });
      // Nothing is written or lost by a swap, so neither an emptied field nor an old long text stops it
      if (rule.kind === 'swap') swapped.add(rows[rows.length - 1]!);
      // Not translated yet: the field stays as it is
      if (rule.kind === 'translate' && !rule.texts.has(subject.id)) waiting.add(rows[rows.length - 1]!);
    }
  }
  // Problems are judged on the included rows only, per language
  const seen = new Map<string, number>();
  for (const row of rows) {
    if (row.excluded || row.skipped) continue;
    if (!swapped.has(row) && !waiting.has(row)) {
      if (row.after.trim() === '') row.problems.push('empty');
      if (charCount(row.after) > max) row.problems.push('too_long');
    }
    const key = `${row.language}\u0000${duplicateKey(row.after, row.language)}`;
    if (row.after.trim() !== '') seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  for (const row of rows) {
    if (row.excluded || row.skipped || row.after.trim() === '') continue;
    if ((seen.get(`${row.language}\u0000${duplicateKey(row.after, row.language)}`) ?? 0) > 1) row.problems.push('duplicate');
  }
  return rows;
}

/** Whether a preview row will be written. */
export function rowApplies(row: RenameRow): boolean {
  return !row.excluded && row.changed && !row.problems.some((p) => BLOCKING_PROBLEMS.includes(p));
}

/** New titles to write, per subject id and language (rows that apply only). */
export function renamedTitles(rows: readonly RenameRow[]): Record<string, Partial<Record<TitleLanguage, string>>> {
  // Ids come from the client's selection. Titles are grouped in a Map (no
  // object lookup by id), then each id is added to a plain object with
  // defineProperty: the result is a plain object (it is passed to a Next
  // server action, which refuses null-prototype objects) and an id like
  // '__proto__' is an ordinary own key that never reaches Object.prototype
  // (CodeQL js/prototype-polluting-assignment).
  const byId = new Map<string, Partial<Record<TitleLanguage, string>>>();
  for (const row of rows) {
    if (!rowApplies(row) || (row.language !== 'en' && row.language !== 'ar')) continue;
    const titles = byId.get(row.id) ?? {};
    titles[row.language] = row.after;
    byId.set(row.id, titles);
  }
  const out: Record<string, Partial<Record<TitleLanguage, string>>> = {};
  for (const [id, titles] of byId) {
    Object.defineProperty(out, id, { value: titles, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/** Counts for the preview's summary line. */
export function renameSummary(rows: readonly RenameRow[]) {
  let applies = 0;
  let blocked = 0;
  let duplicates = 0;
  let unchanged = 0;
  let excluded = 0;
  let skipped = 0;
  for (const row of rows) {
    if (row.excluded) excluded++;
    else if (row.skipped) skipped++;
    else if (row.problems.some((p) => BLOCKING_PROBLEMS.includes(p))) blocked++;
    else if (!row.changed) unchanged++;
    else applies++;
    if (row.problems.includes('duplicate')) duplicates++;
  }
  return { applies, blocked, duplicates, unchanged, excluded, skipped };
}

/**
 * Per-video (subject) counts for the preview summary alongside per-title counts.
 * A video counts as changing when at least one of its chosen languages applies.
 */
export function renameSubjectSummary(rows: readonly RenameRow[]) {
  const byId = new Map<string, RenameRow[]>();
  for (const row of rows) {
    const list = byId.get(row.id);
    if (list) list.push(row);
    else byId.set(row.id, [row]);
  }
  let videos = 0;
  let unchangedVideos = 0;
  let excludedVideos = 0;
  let titles = 0;
  let blocked = 0;
  let duplicates = 0;
  let skipped = 0;
  for (const group of byId.values()) {
    if (group.every((r) => r.excluded)) {
      excludedVideos++;
      continue;
    }
    let anyApplies = false;
    let anyBlocked = false;
    let anySkipped = false;
    for (const row of group) {
      if (row.excluded) continue;
      if (row.skipped) {
        skipped++;
        anySkipped = true;
      } else if (row.problems.some((p) => BLOCKING_PROBLEMS.includes(p))) {
        blocked++;
        anyBlocked = true;
      } else if (row.changed) {
        titles++;
        anyApplies = true;
      }
      if (row.problems.includes('duplicate')) duplicates++;
    }
    if (anyApplies) videos++;
    else if (!anyBlocked && !anySkipped) unchangedVideos++;
  }
  return { videos, titles, unchangedVideos, excludedVideos, blocked, duplicates, skipped };
}

// ---------------------------------------------------------------------------
// Descriptions: append, prepend or replace, per language
// ---------------------------------------------------------------------------

export type TextEditMode = 'append' | 'prepend' | 'replace';

export interface TextEdit {
  mode: TextEditMode;
  text: string;
}

/** Joins with a blank line when both sides have text; replace sets the text as given. */
export function applyTextEdit(current: string | null | undefined, edit: TextEdit): string {
  const base = current ?? '';
  if (edit.mode === 'replace') return edit.text;
  if (!base) return edit.text;
  if (!edit.text) return base;
  return edit.mode === 'append' ? `${base}\n\n${edit.text}` : `${edit.text}\n\n${base}`;
}

// ---------------------------------------------------------------------------
// Staggered publish times
// ---------------------------------------------------------------------------

export type StaggerUnit = 'hours' | 'days';

/**
 * Publish times for `count` videos: the first at `start`, then one every
 * `every` hours or days. `every` 0 gives every video the same time.
 */
export function staggeredTimes(start: Date | string, count: number, every = 0, unit: StaggerUnit = 'days'): string[] {
  const first = (start instanceof Date ? start : new Date(start)).getTime();
  if (Number.isNaN(first) || count <= 0) return [];
  const step = Math.max(0, every);
  return Array.from({ length: count }, (_, i) => {
    const at = new Date(first);
    // Days follow the calendar of the runtime's zone (the browser: the
    // creator's), so "every day at 18:00" stays at 18:00 across DST
    if (unit === 'days') at.setDate(at.getDate() + i * step);
    else at.setTime(first + i * step * 3_600_000);
    return at.toISOString();
  });
}
