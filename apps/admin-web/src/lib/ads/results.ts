/** What a campaign's ads did, without React: the chart's days, the share, and the report a sponsor gets (docs/features/ads.md §Results). */
import {
  AD_LANGUAGE_LABELS,
  AD_PLATFORM_LABELS,
  AD_SURFACE_LABELS,
  adDaysBack,
  dateTimeFormat,
  numberFormat,
  type AdCampaignView,
  type AdCounts,
  type AdDayResult,
  type AdResults,
} from '@al-ummah/shared-types';
import type { Locale } from '@/i18n/config';
import type { Translator } from '@/i18n/translate';
import { adDaysText, adSponsorName } from './model';

/** A sponsor reads smaller numbers of openings as "fewer than 10" */
const FEW = 10;
const DAY_MS = 86_400_000;

/** Every day from the first with counts to the last; a day without any is a gap, not a zero. */
export function everyDay(days: readonly AdDayResult[]): { day: string; result: AdDayResult | null }[] {
  const [first, last] = [days[0]?.day, days[days.length - 1]?.day];
  if (!first || !last) return [];
  const count = Math.round((Date.parse(last) - Date.parse(first)) / DAY_MS) + 1;
  const by = new Map(days.map((d) => [d.day, d]));
  return adDaysBack(last, count).reverse().map((day) => ({ day, result: by.get(day) ?? null }));
}

/** Opened out of shown, where opening can be counted at all; null when nothing was shown there. */
export function openedShare(results: AdResults): number | null {
  const counted = results.platforms.filter((p) => p.opened !== null);
  const shown = counted.reduce((n, p) => n + p.shown, 0);
  return shown ? counted.reduce((n, p) => n + (p.opened ?? 0), 0) / shown : null;
}

export const adDayText = (day: string, locale: Locale, year = false): string =>
  dateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC', ...(year ? { year: 'numeric' } : {}) }).format(new Date(`${day}T00:00:00Z`));

/** Days in words, those in a row as one: "Jan 5 – Jan 9, Jan 12". A file gets plain dates. */
export function adDayList(days: readonly string[], locale: Locale, t: Translator, file = false): string {
  const text = (day: string) => (file ? day : adDayText(day, locale));
  const runs: string[][] = [];
  for (const day of days) {
    const run = runs[runs.length - 1];
    if (run && Date.parse(day) - Date.parse(run[run.length - 1]!) === DAY_MS) run.push(day);
    else runs.push([day]);
  }
  return runs.map((r) => (r.length === 1 ? text(r[0]!) : `${text(r[0]!)} – ${text(r[r.length - 1]!)}`)).join(t('common.listSep'));
}

/** Are there numbers at all? Without, a total of zero would say that nobody saw the ad. */
export const hasNumbers = (r: AdResults): boolean => r.days.length > 0 || (r.today === 'read' && !r.missing.length);

/**
 * The days the report marks as much higher than usual: those that were compared with other days of the ad. The others the
 * admins are told about had nothing like that to go by, and a popular ad would carry the mark for no reason.
 */
export const reportHighDays = (r: Pick<AdResults, 'days' | 'unusual'>): ReadonlySet<string> => {
  const high = new Set(r.unusual.filter((u) => u.why === 'usual' || u.why === 'early').map((u) => u.day));
  return new Set(r.days.map((d) => d.day).filter((day) => high.has(day)));
};

export interface ReportTable {
  key: 'days' | 'surfaces' | 'languages' | 'platforms';
  title: string;
  head: string[];
  rows: string[][];
}

export interface AdReport {
  title: string;
  headline: string;
  facts: [string, string][];
  tables: ReportTable[];
  notes: string[];
}

/**
 * The report, in its own language whatever the admin's is. `file`: plain digits and dates, for a spreadsheet. It names
 * the ad by its headline: the campaign's own name is only for us.
 */
export function adReport({ campaign: c, results: r, locale, t, now, file = false }: { campaign: AdCampaignView; results: AdResults; locale: Locale; t: Translator; now: Date; file?: boolean }): AdReport {
  const ad = c.approved ?? c.latest;
  const format = numberFormat(locale);
  const count = (n: number) => (file ? String(n) : format.format(n));
  const opened = (n: number | null) => (n === null ? t('ads.report.notMeasured') : n < FEW ? t('ads.report.few') : count(n));
  const moment = (at: Date) => dateTimeFormat(locale, { dateStyle: 'long', timeZone: 'America/New_York' }).format(at);
  // Shown and opened are approximate (docs/features/ads.md §Counting). A file keeps plain numbers, so its labels say it
  const head = [t('ads.report.shownAbout'), t('ads.report.openedAbout')];
  const label = (i: 0 | 1) => (file ? head[i]! : t(i ? 'ads.results.opened' : 'ads.results.shown'));
  const about = (n: number | null, text: string) => (file || n === null || n === 0 || text === t('ads.report.few') ? text : t('ads.report.about', { count: text }));
  const cells = (x: AdCounts) => [count(x.shown), opened(x.opened)];
  const high = reportHighDays(r);
  const marked = r.days.some((d) => d.estimated || d.soFar || high.has(d.day));
  const total = (n: number | null, text: string) => (hasNumbers(r) ? about(n, text) : t('ads.report.noNumbers'));
  const mark = (d: AdDayResult) => [d.estimated && t('ads.report.estimated'), d.soFar && t('ads.report.soFar'), high.has(d.day) && t('ads.report.high')].filter(Boolean).join(t('common.listSep'));
  const paidBy = locale === 'ar' ? ad.paidByAr : ad.paidByEn;
  const texts = ad.texts[locale] ?? ad.texts.en ?? ad.texts.ar;
  const all: AdCounts[] = [r.total, ...r.days, ...r.surfaces, ...r.languages, ...r.platforms];

  return {
    title: t('ads.report.title'),
    headline: texts?.headline ?? '',
    facts: [
      [t('ads.facts.sponsor'), adSponsorName(ad.sponsor, locale)],
      ...(paidBy ? [[t('ads.facts.paidBy'), paidBy] as [string, string]] : []),
      [t('ads.facts.dates'), adDaysText(ad, locale)],
      ...(c.stopped ? [[t('ads.report.stopped'), moment(new Date(c.stopped.at))] as [string, string]] : []),
      ...(r.missing.length ? [[t('ads.report.notIncluded'), adDayList(r.missing, locale, t, file)] as [string, string]] : []),
      [label(0), total(r.total.shown, count(r.total.shown))],
      [label(1), total(r.total.opened, opened(r.total.opened))],
      [t('ads.results.reports'), count(r.reports)],
      [t('ads.report.made'), moment(now)],
    ],
    tables: [
      {
        key: 'days',
        title: t('ads.results.byDay'),
        head: [t('ads.results.day'), ...head, ...(marked ? [t('ads.report.note')] : [])],
        rows: r.days.map((d) => [file ? d.day : adDayText(d.day, locale), ...cells(d), ...(marked ? [mark(d)] : [])]),
      },
      { key: 'surfaces', title: t('ads.results.byPlace'), head: [t('ads.results.place'), ...head], rows: r.surfaces.map((x) => [AD_SURFACE_LABELS[x.key][locale], ...cells(x)]) },
      { key: 'languages', title: t('ads.results.byLanguage'), head: [t('ads.results.language'), ...head], rows: r.languages.map((x) => [AD_LANGUAGE_LABELS[x.key][locale], ...cells(x)]) },
      { key: 'platforms', title: t('ads.results.byPlatform'), head: [t('ads.results.platform'), ...head], rows: r.platforms.map((x) => [AD_PLATFORM_LABELS[x.key][locale], ...cells(x)]) },
    ],
    notes: [
      ...(r.missing.length ? [t('ads.report.missingNote')] : []),
      ...(r.today === 'unavailable' ? [t('ads.report.todayMissing')] : []),
      ...(high.size ? [t('ads.report.highNote')] : []),
      t('ads.results.whatCounts'),
      t('ads.report.openedCounts'),
      t('ads.report.approximate'),
      t('ads.report.limits'),
      t('ads.report.days'),
      ...(r.days.some((d) => d.estimated) ? [t('ads.results.estimated')] : []),
      ...(r.days.some((d) => d.soFar) ? [t('ads.report.soFarNote')] : []),
      ...(all.some((x) => x.opened === null) ? [t('ads.report.tv')] : []),
      ...(hasNumbers(r) && all.some((x) => x.opened !== null && x.opened < FEW) ? [t('ads.report.fewNote')] : []),
    ],
  };
}

/** A spreadsheet runs a cell that starts with one of these as a formula, also a full-width one, and also after spaces or marks nobody sees */
const FORMULA = /^(?:[\t\r\n]|[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠])/u;
/** The same inside a cell: where the computer's list separator is ";", Excel starts a new cell there, whatever the quotes say */
const INNER_FORMULA = /([;\t\r\n])(?=[\s\p{Cc}\p{Cf}"]*[=+\-@＝＋－＠])/gu;
const cell = (text: string) => {
  const inner = text.replace(INNER_FORMULA, "$1'");
  const safe = FORMULA.test(text) ? `'${inner}` : inner;
  return /[",;\t\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

/** The report as a file for a spreadsheet. The first character tells Excel it is UTF-8, which Arabic needs. */
export function reportCsv(report: AdReport): string {
  const lines = [[report.title, report.headline], ...report.facts, ...report.tables.flatMap((x) => [[], [x.title], x.head, ...x.rows]), [], ...report.notes.map((n) => [n])];
  return `\uFEFF${lines.map((l) => l.map(cell).join(',')).join('\r\n')}\r\n`;
}
