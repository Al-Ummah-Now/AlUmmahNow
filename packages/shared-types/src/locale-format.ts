/**
 * The one place that formats numbers, dates and times for people to read, in every app
 * (web, admin-web, emails and the other servers).
 *
 * Owner decision (2026-11-15, #1488/#1496): Arabic text uses Eastern Arabic (Hindi) numerals
 * ٠–٩ everywhere (counts, dates, times, durations, percentages, money); English uses Arabic
 * numerals 0–9. The numbering system is always explicit: plain "ar" formats 0–9 in Node and
 * Chromium but ٠–٩ in WebKit, so a page rendered on the server and hydrated in Safari would
 * disagree (React #418). Every formatter here pins it, so the server and every browser agree.
 *
 * Money in Arabic uses the currency's Arabic name: «١٢٫٦٩ دولار أمريكي» (never «US$»).
 *
 * Code, ids, URLs, slugs, versions and typed input are not formatted here and stay as written.
 * Typed numbers accept both digit systems: `parseDigits` turns ٠–٩ into 0–9 before parsing.
 *
 * Pure: no DOM, no React. Formatters are cached per locale and options.
 */

export type FormatLocale = string;

const ARABIC = /^ar(?:$|[-_])/i;

/** True for "ar", "ar-EG", "ar_SA", ... */
export function isArabicLocale(locale: FormatLocale | null | undefined): boolean {
  return ARABIC.test(locale ?? '');
}

/**
 * The BCP 47 tag every Intl formatter gets: Arabic is always `ar-u-nu-arab` (٠–٩, Gregorian
 * calendar: `ar-SA` would switch to the Hijri calendar), anything else keeps its language and
 * region with Arabic numerals 0–9 pinned.
 */
export function intlLocale(locale: FormatLocale | null | undefined): string {
  const tag = (locale ?? '').trim().replace(/_/g, '-');
  if (isArabicLocale(tag)) return 'ar-u-nu-arab';
  const ext = tag.toLowerCase().indexOf('-u-');
  const base = (ext >= 0 ? tag.slice(0, ext) : tag) || 'en';
  try {
    return Intl.getCanonicalLocales(`${base}-u-nu-latn`)[0];
  } catch {
    return 'en-u-nu-latn';
  }
}

// tenant-safe: the runtime's formatters
const cache = new Map<string, unknown>();
function cached<T>(kind: string, locale: FormatLocale, options: object | undefined, make: (tag: string) => T): T {
  const tag = intlLocale(locale);
  const key = `${kind}|${tag}|${options ? JSON.stringify(options) : ''}`;
  let value = cache.get(key) as T | undefined;
  if (value === undefined) {
    value = make(tag);
    if (cache.size > 500) cache.clear();
    cache.set(key, value);
  }
  return value;
}

/** Language names in the reader's locale, including any script or region in the tag. */
export function formatLanguageName(locale: FormatLocale, tag: string): string {
  const options = { type: 'language', style: 'short', languageDisplay: 'standard' } as const;
  try {
    return cached('language', locale, options, (l) => new Intl.DisplayNames(l, options)).of(tag) ?? tag;
  } catch {
    return tag;
  }
}

/** A country's name in the reader's locale from its two-letter code: "Egypt", «مصر» */
export function formatCountryName(locale: FormatLocale, code: string): string {
  const options = { type: 'region' } as const;
  try {
    return cached('region', locale, options, (l) => new Intl.DisplayNames(l, options)).of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * Owner decision (2026-11-21, replaces 2026-11-15's «٬»): Arabic numbers are never grouped, so
 * the decimal mark «٫» is the only mark inside one: «٤٨٨٧», «١٢٣٤٫٥», «٥٠٦٢٫٦ س». ICU's Arabic
 * thousands mark U+066C «٬» is drawn in the same comma shape as «٫» by most Arabic UI fonts
 * (Plex, Noto Kufi, Amiri), so «١٥٬٤١٩٫٩» read as 15,419,9; a space group was tried and dropped
 * too. English keeps its grouping: "4,887". Counts from 1,000 on are shown compact («٤٫٨ ألف», «١٫٢ م»).
 */
const ARABIC_NO_GROUPING = { useGrouping: false } as const;

/** A cached Intl.NumberFormat with the locale's digits pinned (Arabic never grouped). */
export function numberFormat(locale: FormatLocale, options?: Intl.NumberFormatOptions): Intl.NumberFormat {
  return cached('n', locale, options, (tag) => new Intl.NumberFormat(tag, isArabicLocale(tag) ? { ...options, ...ARABIC_NO_GROUPING } : options));
}

/**
 * ICU versions disagree on the space inside a date or time: WebKit writes U+00A0 before «م/ص»
 * in an Arabic 12-hour time where Node writes U+0020 (and some ICUs write U+202F before "PM").
 * A time rendered on the server and again in Safari then differs (React #418). Every date and
 * time from here has those spaces as a plain U+0020, so all runtimes write the same text.
 */
const ODD_SPACE = /[\u00a0\u202f\u2009]/g;
export function normalizeSpaces(text: string): string {
  return text.replace(ODD_SPACE, ' ');
}

/** The month, then the year: Safari puts «،» between them («٢٨ ديسمبر، ٢٠٢٦») */
const COMMA_BEFORE_YEAR = /(?<=\p{L})، (?=[0-9\u0660-\u0669]{4}(?![0-9\u0660-\u0669]))/gu;
/** Safari's short days are without «ال» */
const SHORT_DAY = /^(?=(?:أحد|اثنين|ثلاثاء|أربعاء|خميس|جمعة|سبت)(?:،|$))/u;
/** Safari: "Dec 28 at 11:14 PM". With a long date every browser and the server say "at" */
const AT_TIME = / at (?=\d)/g;

/**
 * The same date as the server writes it. Safari's language data differs in three places; React then finds other text
 * than the server's (#418), throws the whole page away and builds it again, under the person's finger.
 */
function normalizeDate(text: string, tag: string, options?: Intl.DateTimeFormatOptions): string {
  const spaced = normalizeSpaces(text);
  if (tag.startsWith('ar')) return spaced.replace(COMMA_BEFORE_YEAR, ' ').replace(SHORT_DAY, 'ال');
  return options?.dateStyle === 'long' || options?.dateStyle === 'full' ? spaced : spaced.replace(AT_TIME, ', ');
}

/** A cached Intl.DateTimeFormat with the locale's digits pinned and its text made the same everywhere. */
export function dateTimeFormat(locale: FormatLocale, options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  return cached('d', locale, options, (tag) => {
    const same = (text: string) => normalizeDate(text, tag, options);
    const real = new Intl.DateTimeFormat(tag, options);
    const wrapped = {
      format: (date?: Date | number) => same(real.format(date)),
      formatToParts: (date?: Date | number) => real.formatToParts(date).map((part) => ({ ...part, value: normalizeSpaces(part.value) })),
      resolvedOptions: () => real.resolvedOptions(),
    };
    const range = (real as unknown as { formatRange?: (a: Date | number, b: Date | number) => string }).formatRange;
    if (range) Object.assign(wrapped, { formatRange: (a: Date | number, b: Date | number) => same(range.call(real, a, b)) });
    return wrapped as unknown as Intl.DateTimeFormat;
  });
}

/** A cached Intl.RelativeTimeFormat with the locale's digits pinned. */
export function relativeTimeFormat(locale: FormatLocale, options?: Intl.RelativeTimeFormatOptions): Intl.RelativeTimeFormat {
  return cached('r', locale, options, (tag) => new Intl.RelativeTimeFormat(tag, options));
}

/** Cached plural rules for the locale (Arabic has six forms, English two). */
export function pluralRules(locale: FormatLocale, options?: Intl.PluralRulesOptions): Intl.PluralRules {
  return cached('p', locale, options, (tag) => new Intl.PluralRules(tag, options));
}

/** The CLDR plural form of `count`: "zero" | "one" | "two" | "few" | "many" | "other". */
export function pluralCategory(locale: FormatLocale, count: number): Intl.LDMLPluralRule {
  return pluralRules(locale).select(count);
}

/** "A, B and C" / «A وB وC»: names joined in the locale's words (twin of AlUmmahNowAuth packages/ui formatList). */
export function formatList(locale: FormatLocale, items: readonly string[], type: 'conjunction' | 'disjunction' = 'conjunction'): string {
  // Intl.ListFormat is ES2021; this package's lib is older, so it is typed here. `disjunction`: "A, B or C" / «A أو B أو C»
  const ListFormat = (Intl as unknown as { ListFormat: new (locale: string, options: { style: 'long'; type: 'conjunction' | 'disjunction' }) => { format(items: readonly string[]): string } }).ListFormat;
  return new ListFormat(isArabicLocale(locale) ? 'ar' : 'en', { style: 'long', type }).format(items);
}

/** 1234.5 -> "1,234.5" / «١٢٣٤٫٥» (Arabic never grouped). Non-finite values become 0. */
export function formatNumber(locale: FormatLocale, value: number, options?: Intl.NumberFormatOptions): string {
  return numberFormat(locale, options).format(Number.isFinite(value) ? value : 0);
}

/** A whole number: 5400 -> "5,400" / «٥٤٠٠» (Arabic never grouped). */
export function formatInteger(locale: FormatLocale, value: number): string {
  return formatNumber(locale, Math.round(Number.isFinite(value) ? value : 0), { maximumFractionDigits: 0 });
}

/** A number with exactly `digits` decimals, in place of `toFixed` for display: 3.14159, 2 -> «٣٫١٤». */
export function formatFixed(locale: FormatLocale, value: number, digits: number, options?: Intl.NumberFormatOptions): string {
  return formatNumber(locale, value, { minimumFractionDigits: digits, maximumFractionDigits: digits, ...options });
}

/**
 * Arabic scale words (owner's rule 2026-11-20, millions changed 2026-11-21; the same on Android,
 * Apple, Desktop and web). The number shown is cut (not rounded) to one decimal, then for
 * thousands and billions:
 * - exactly 1: the word alone, no digit: «ألف», «مليار»;
 * - exactly 2: the dual alone, no digit: «ألفان» on its own, the construct form «ألفا» before a
 *   noun («ألفا مشاهدة»); a digit is never followed by the dual;
 * - whole 3–10: the plural: «٣ آلاف», «٣ مليارات»;
 * - 11+ and every decimal: the singular: «١١ ألف», «١٫٣ ألف», «٢٫٥ ألف» before a noun («١٢ ألف مشاهدة»);
 *   standing alone (stat cards, chart ticks), a whole number ending in 11–99 takes the accusative
 *   (tamyiz): «١٢ ألفًا», «١٢٠ ألفًا», «١٢ مليارًا»; 100, 200 … and decimals stay singular («١٠٠ ألف»,
 *   «١١٫٥ ألف») (owner 2026-11-21, as Android #51 and Desktop #69).
 * Millions are always the digit and «م»: «١ م», «٢ م», «١٫٢ م», «١٥ م» (the words «مليون /
 * مليونا / ملايين» are gone). ICU gets the words wrong («٢ ألف», «١٠ ألف», «٣ مليون») and differs
 * between runtimes, so Arabic compact numbers are built here.
 */
type ArabicScale = { size: number; abbreviation?: string; one: string; dual: string; construct: string; few: string; accusative: string };
const AR_SCALES: readonly ArabicScale[] = [
  { size: 1e9, one: 'مليار', dual: 'ملياران', construct: 'مليارا', few: 'مليارات', accusative: 'مليارًا' },
  { size: 1e6, abbreviation: 'م', one: 'م', dual: 'م', construct: 'م', few: 'م', accusative: 'م' },
  { size: 1e3, one: 'ألف', dual: 'ألفان', construct: 'ألفا', few: 'آلاف', accusative: 'ألفًا' },
];

/** `value` cut (not rounded) to `digits` decimals: 1.39 -> 1.3, 2.999 -> 2.9. */
function truncate(value: number, digits: number): number {
  const factor = 10 ** Math.max(0, Math.floor(digits));
  return Math.floor(value * factor + 1e-9) / factor;
}

function formatCompactArabic(value: number, maximumFractionDigits: number, beforeNoun: boolean): string {
  const safe = Number.isFinite(value) ? value : 0;
  const sign = safe < 0 ? -1 : 1;
  const abs = Math.abs(safe);
  const scale = AR_SCALES.find((s) => abs >= s.size);
  if (!scale) return formatNumber('ar', sign * truncate(abs, maximumFractionDigits), { maximumFractionDigits });
  const shown = truncate(abs / scale.size, maximumFractionDigits);
  const whole = Number.isInteger(shown);
  // U+00A0 between the number and its scale word, as Intl writes it: they never break apart.
  if (scale.abbreviation) return `${formatNumber('ar', sign * shown, { maximumFractionDigits })}\u00a0${scale.abbreviation}`;
  if (sign > 0 && whole && shown === 1) return scale.one;
  if (sign > 0 && whole && shown === 2) return beforeNoun ? scale.construct : scale.dual;
  const lastTwo = shown % 100;
  const word = whole && shown >= 3 && shown <= 10 ? scale.few
    : !beforeNoun && whole && lastTwo >= 11 && lastTwo <= 99 ? scale.accusative
    : scale.one;
  return `${formatNumber('ar', sign * shown, { maximumFractionDigits })}\u00a0${word}`;
}

export interface CompactOptions {
  /**
   * A noun follows («ألفا مشاهدة», «١٢ ألف مشاهدة»): the construct dual, and no accusative.
   * Standing alone (cards, ticks), 11–99 takes the accusative: «١٢ ألفًا».
   */
  beforeNoun?: boolean;
}

/**
 * `value` cut (not rounded) at the scale the compact form shows it in, so every language shows
 * the same number: 33,600 → 33.6K, 2,999 → 2.9K (Intl would say "3K"), 999,999 → 999.9K.
 */
function truncateCompact(value: number, maximumFractionDigits: number): number {
  const safe = Number.isFinite(value) ? value : 0;
  const abs = Math.abs(safe);
  const size = abs >= 1e12 ? 1e12 : abs >= 1e9 ? 1e9 : abs >= 1e6 ? 1e6 : abs >= 1e3 ? 1e3 : 1;
  return Math.sign(safe) * truncate(abs / size, maximumFractionDigits) * size;
}

/**
 * 4200 -> "4.2K" / «٤٫٢ ألف». Every language cuts to `maximumFractionDigits` decimals (owner
 * 2026-11-20, as Android and Apple do): 1,299 is "1.2K" and «١٫٢ ألف», never "1.3K". Arabic also
 * makes the scale word agree with the number shown: «ألف», «ألفان», «٣ آلاف», «١٫٣ ألف»; with
 * `beforeNoun`, exactly two is «ألفا»/«مليارا»; millions are «١ م», «١٫٢ م». English keeps K/M/B.
 */
export function formatCompact(locale: FormatLocale, value: number, maximumFractionDigits = 1, options: CompactOptions = {}): string {
  if (isArabicLocale(locale)) return formatCompactArabic(value, maximumFractionDigits, options.beforeNoun === true);
  return formatNumber(locale, truncateCompact(value, maximumFractionDigits), { notation: 'compact', maximumFractionDigits });
}

/**
 * The mark between values in a meta line (views, date, counts, roles). Arabic uses the Arabic comma,
 * attached to the value before it: «الأمة الآن، ٣ م مشاهدة». A dot («•», «·») reads as the digit zero
 * next to Arabic digits: «عام • ١٢ ألف» reads as «١٢٠ ألف» (owner 2026-11-21, as Android #51 and
 * Desktop #69). English keeps its separator.
 */
/** The mark alone, for rows that space their parts themselves: «،» in Arabic, else `en` (• by default). */
export function metaMark(locale: FormatLocale, en: '•' | '·' = '•'): string {
  return isArabicLocale(locale) ? '،' : en;
}

/** The mark with its spacing, for text: "A • B" in English, «أ، ب» in Arabic (no space before the comma). */
export function metaSeparator(locale: FormatLocale, en: '•' | '·' = '•'): string {
  return isArabicLocale(locale) ? '، ' : ` ${en} `;
}

/** The parts that are there, joined: joinMeta('ar', ['مشاهدتان', null, 'قبل ٥ دقائق']) → «مشاهدتان، قبل ٥ دقائق». */
export function joinMeta(locale: FormatLocale, parts: ReadonlyArray<string | null | undefined | false>, en: '•' | '·' = '•'): string {
  return parts.filter((p): p is string => typeof p === 'string' && p.trim() !== '').join(metaSeparator(locale, en));
}

/** A ratio (0.42) as a percentage: "42%" / «٤٢٪». */
export function formatPercent(locale: FormatLocale, ratio: number, options?: Intl.NumberFormatOptions): string {
  return formatNumber(locale, ratio, { style: 'percent', maximumFractionDigits: 0, ...options });
}

/**
 * A cached money formatter: "$12.69" in English, «١٢٫٦٩ دولار أمريكي» in Arabic (the currency's
 * Arabic name, `currencyDisplay: 'name'`, never the «US$» symbol). Two decimals unless the
 * options set their own fraction or significant digits.
 */
export function moneyFormat(locale: FormatLocale, currency = 'USD', options?: Intl.NumberFormatOptions): Intl.NumberFormat {
  const o = options ?? {};
  const ownDigits = o.minimumFractionDigits !== undefined || o.maximumFractionDigits !== undefined || o.maximumSignificantDigits !== undefined || o.minimumSignificantDigits !== undefined;
  return numberFormat(locale, {
    style: 'currency',
    currency,
    ...(ownDigits ? {} : { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    ...o,
    ...(isArabicLocale(locale) ? { currencyDisplay: 'name' } : {}),
  });
}

/** Money as text; see `moneyFormat`. */
export function formatMoney(locale: FormatLocale, amount: number, currency = 'USD', options?: Intl.NumberFormatOptions): string {
  return moneyFormat(locale, currency, options).format(Number.isFinite(amount) ? amount : 0);
}

/** A value with a unit ("3.5 sec" / «٣٫٥ ث»): any Intl unit, short by default. */
export function formatUnit(locale: FormatLocale, value: number, unit: string, options?: Intl.NumberFormatOptions): string {
  return formatNumber(locale, value, { style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: 1, ...options });
}

const BYTE_UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte', 'petabyte'] as const;

/**
 * Bytes in the largest whole unit (1024 steps): 1536 -> "1.5 kB" / «١٫٥ كيلوبايت». Arabic writes the unit
 * in full and never groups digits, the same as the Tools app («١٫٢ غيغابايت», «٩٢١٫٦ ميغابايت»).
 */
export function formatBytes(locale: FormatLocale, bytes: number, options?: Intl.NumberFormatOptions): string {
  let value = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  let index = 0;
  // From 1000 of a unit the next one up: 1000 MB reads "1 GB" (0.98 rounds to 1), never "1,000 MB"
  while (value >= 1000 && index < BYTE_UNITS.length - 1) {
    value /= 1024;
    index += 1;
  }
  const arabic = isArabicLocale(locale);
  return formatUnit(locale, value, BYTE_UNITS[index], {
    maximumFractionDigits: index === 0 ? 0 : 1,
    unitDisplay: arabic || index === 0 ? 'long' : 'short',
    ...(arabic ? { useGrouping: false } : {}),
    ...options,
  });
}

type DateInput = Date | string | number;

function toDate(value: DateInput): Date {
  return value instanceof Date ? value : new Date(value);
}

/** A date ("Nov 15, 2026" / «١٥ نوفمبر ٢٠٢٦»); an unreadable value comes back as written. */
export function formatDate(locale: FormatLocale, value: DateInput, options: Intl.DateTimeFormatOptions = { dateStyle: 'medium' }): string {
  const date = toDate(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return dateTimeFormat(locale, options).format(date);
}

/** A time of day ("3:05 PM" / «٣:٠٥ م»). */
export function formatTime(locale: FormatLocale, value: DateInput, options: Intl.DateTimeFormatOptions = { timeStyle: 'short' }): string {
  return formatDate(locale, value, options);
}

/** A date and time ("Nov 15, 2026, 3:05 PM"). */
export function formatDateTime(locale: FormatLocale, value: DateInput, options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' }): string {
  return formatDate(locale, value, options);
}

/** Parts of a formatted date, for layouts that place day, month and year themselves. */
export function formatDateToParts(locale: FormatLocale, value: DateInput, options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormatPart[] {
  const date = toDate(value);
  if (Number.isNaN(date.getTime())) return [];
  return dateTimeFormat(locale, options).formatToParts(date);
}

/** "in 3 days" / «خلال ٣ أيام», "yesterday" with `numeric: 'auto'`. */
export function formatRelativeTime(locale: FormatLocale, value: number, unit: Intl.RelativeTimeFormatUnit, options?: Intl.RelativeTimeFormatOptions): string {
  return relativeTimeFormat(locale, options).format(Math.round(value), unit);
}

const AGO_UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
  ['second', 1],
];

/**
 * How long ago (or how far ahead) a moment is, in its largest whole unit: "3 days ago" /
 * «قبل ٣ أيام». Under a minute is "now" / «الآن» unless `seconds` is set.
 */
export function formatTimeAgo(locale: FormatLocale, value: DateInput, options: { now?: number; numeric?: 'always' | 'auto'; seconds?: boolean; style?: Intl.RelativeTimeFormatStyle } = {}): string {
  const date = toDate(value);
  if (Number.isNaN(date.getTime())) return '';
  const diff = (date.getTime() - (options.now ?? Date.now())) / 1000;
  const abs = Math.abs(diff);
  const rtf = relativeTimeFormat(locale, { numeric: options.numeric ?? 'auto', ...(options.style ? { style: options.style } : {}) });
  // "now" / «الآن» needs numeric 'auto' ('always' would say "in 0 seconds")
  if (abs < 60 && !options.seconds) return relativeTimeFormat(locale, { numeric: 'auto' }).format(0, 'second');
  for (const [unit, size] of AGO_UNITS) {
    if (abs >= size || unit === 'second') return rtf.format(Math.trunc(diff / size), unit);
  }
  return relativeTimeFormat(locale, { numeric: 'auto' }).format(0, 'second');
}

/** A clock-style length: 75 -> "1:15", 3725 -> "1:02:05" / «١:٠٢:٠٥». */
export function formatClock(locale: FormatLocale, seconds: number): string {
  const total = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const plain = numberFormat(locale, { useGrouping: false });
  const two = numberFormat(locale, { minimumIntegerDigits: 2, useGrouping: false });
  return h > 0 ? `${plain.format(h)}:${two.format(m)}:${two.format(s)}` : `${plain.format(m)}:${two.format(s)}`;
}

/** Millisecond media timecode with tenths. Keep its display left to right in every locale. */
export function formatMediaTimecode(locale: FormatLocale, ms: number): string {
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  const tenths = Math.floor((ms % 1000) / 100);
  const two = numberFormat(locale, { minimumIntegerDigits: 2, useGrouping: false });
  const one = numberFormat(locale, { useGrouping: false });
  const decimal = locale === 'ar' ? '٫' : '.';
  const tail = `${two.format(minutes)}:${two.format(seconds)}${decimal}${one.format(tenths)}`;
  return hours ? `${one.format(hours)}:${tail}` : tail;
}

/**
 * A length in words, largest units first ("1 hr 5 min" / «١ س ٥ د»). `units` picks how many
 * non-zero parts show (default 2); under a second shows "0 sec".
 */
export function formatDurationWords(locale: FormatLocale, seconds: number, options: { units?: number; unitDisplay?: 'short' | 'long' | 'narrow' } = {}): string {
  const total = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  const sizes: Array<[string, number]> = [['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]];
  const parts: string[] = [];
  let rest = total;
  for (const [unit, size] of sizes) {
    const n = Math.floor(rest / size);
    rest -= n * size;
    if (n > 0 && parts.length < (options.units ?? 2)) parts.push(formatUnit(locale, n, unit, { unitDisplay: options.unitDisplay ?? 'short', maximumFractionDigits: 0 }));
  }
  return parts.length ? parts.join(' ') : formatUnit(locale, 0, 'second', { unitDisplay: options.unitDisplay ?? 'short' });
}

const EASTERN = '٠١٢٣٤٥٦٧٨٩';
const PERSIAN = '۰۱۲۳۴۵۶۷۸۹';

/**
 * Digits already in a string (a pre-built label such as "2026-11", a server value) shown in the
 * locale's digits: Arabic turns 0–9 into ٠–٩, other locales leave the text as is. Only for
 * text that is a number or a date; never for ids, codes, URLs or names.
 */
export function localizeDigits(locale: FormatLocale, text: string | number): string {
  const value = String(text);
  return isArabicLocale(locale) ? value.replace(/[0-9]/g, (d) => EASTERN[Number(d)]) : value;
}

/**
 * Typed text with ٠–٩ (and Persian ۰–۹) turned into 0–9, the Arabic decimal mark «٫» into "."
 * and any thousands marks dropped (Arabic «٬», or a narrow no-break space, pasted from elsewhere).
 * Use on every typed number before parsing.
 */
export function parseDigits(text: string): string {
  return String(text ?? '')
    .replace(/[٠-٩]/g, (d) => String(EASTERN.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(PERSIAN.indexOf(d)))
    .replace(/٫/g, '.')
    .replace(/[٬\u202f]/g, '');
}

/** A typed number in either digit system; NaN when it isn't one. */
export function parseLocaleNumber(text: string): number {
  const clean = parseDigits(text).replace(/[,\s  ]/g, '').trim();
  return clean === '' ? Number.NaN : Number(clean);
}

export type TemplateParams = Record<string, string | number | null | undefined>;

const decimals = (literal: string) => (literal.includes('.') ? literal.length - literal.indexOf('.') - 1 : 0);

/**
 * A number written in a message itself, as a placeholder the formatter fills, so a message
 * never carries digits of one system: `{#30}` → «٣٠» / "30" (decimals kept: `{#0.30}` → «٠٫٣٠»),
 * `{#50%}` → «٥٠٪» / "50%", `{$0.011}` → money with the decimals written.
 */
function inlineNumber(locale: FormatLocale, kind: string, literal: string, percent: string): string {
  const value = Number(literal);
  const digits = decimals(literal);
  if (kind === '$') return formatMoney(locale, value, 'USD', { minimumFractionDigits: Math.max(2, digits), maximumFractionDigits: Math.max(2, digits) });
  if (percent) return formatPercent(locale, value / 100, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return formatNumber(locale, value, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

const PLURAL_HEAD = /\{(\w+),\s*plural,/g;

/** The plural form's text from `one {…} two {…} other {…}` (nested braces allowed). */
function pluralOptions(body: string): Record<string, string> {
  const options: Record<string, string> = {};
  let i = 0;
  while (i < body.length) {
    const key = /^\s*([\w=]+)\s*\{/.exec(body.slice(i));
    if (!key) break;
    let j = i + key[0].length;
    let depth = 1;
    const start = j;
    while (j < body.length && depth > 0) {
      if (body[j] === '{') depth += 1;
      else if (body[j] === '}') depth -= 1;
      j += 1;
    }
    options[key[1]] = body.slice(start, j - 1);
    i = j;
  }
  return options;
}

/** A plural param as a number: numbers as they are, formatted text («١٢٣٤», or older «١٬٢٣٤» / «١ ٢٣٤», "1,234") parsed, anything else NaN. */
function pluralValue(value: string | number | null | undefined): number {
  if (typeof value === 'number') return value;
  if (value === null || value === undefined) return Number.NaN;
  return parseLocaleNumber(String(value).replace(/[\u200e\u200f\u061c]/g, ''));
}

/**
 * ICU plural selects: `{count, plural, zero {…} one {…} two {…} few {…} many {…} other {…}}`.
 * The form is the CLDR category of the count (Arabic has all six, English one/other); a missing
 * form falls back to `other`. `#` in the form is the count in the locale's digits. Text that
 * is not a plain number (a compact «١٫٣ ألف») takes `other`.
 */
function fillPlurals(locale: FormatLocale, template: string, params: TemplateParams, missing?: string): string {
  let out = '';
  let last = 0;
  PLURAL_HEAD.lastIndex = 0;
  for (let m = PLURAL_HEAD.exec(template); m; m = PLURAL_HEAD.exec(template)) {
    let j = m.index + m[0].length;
    let depth = 1;
    while (j < template.length && depth > 0) {
      if (template[j] === '{') depth += 1;
      else if (template[j] === '}') depth -= 1;
      j += 1;
    }
    const options = pluralOptions(template.slice(m.index + m[0].length, j - 1));
    const raw = params[m[1]];
    const n = pluralValue(raw);
    const form = Number.isFinite(n) ? options[pluralCategory(locale, n)] ?? options.other : options.other;
    const shown = raw === undefined || raw === null ? missing ?? `{${m[1]}}` : typeof raw === 'number' ? formatNumber(locale, raw) : raw;
    out += template.slice(last, m.index) + (form ?? '').replace(/(^|[^{])#/g, (_, before: string) => `${before}${shown}`);
    last = j;
    PLURAL_HEAD.lastIndex = j;
  }
  return out + template.slice(last);
}

/**
 * Fills `{name}` placeholders. Numbers go through `formatNumber`, so «آخر {days} أيام» with
 * days 7 reads «آخر ٧ أيام» in Arabic and "Last 7 days" in English. Strings are inserted as
 * they are. An unknown placeholder stays as written unless `missing` is given. Numbers written
 * in the message are placeholders too (`{#7}`, `{#50%}`, `{$0.011}`, see inlineNumber).
 *
 * A number before a noun uses a plural select so the noun agrees with it (owner 2026-11-20,
 * #1666): `{count, plural, one {مشاهدة واحدة} two {مشاهدتان} few {# مشاهدات} other {# مشاهدة}}`
 * and `{count, plural, one {# view} other {# views}}`; see fillPlurals.
 */
export function fillTemplate(locale: FormatLocale, template: string, params: TemplateParams = {}, missing?: string): string {
  return fillPlurals(locale, template, params, missing)
    .replace(/\{([#$])(-?\d+(?:\.\d+)?)(%?)\}/g, (_, kind: string, literal: string, percent: string) => inlineNumber(locale, kind, literal, percent))
    .replace(/\{(\w+)\}/g, (match, name: string) => {
      const value = params[name];
      if (value === undefined || value === null) return missing ?? match;
      return typeof value === 'number' ? formatNumber(locale, value) : value;
    });
}

/** True when the text has any 0–9 (for guard tests on Arabic output). */
export function hasArabicNumerals(text: string): boolean {
  return /[0-9]/.test(text);
}
