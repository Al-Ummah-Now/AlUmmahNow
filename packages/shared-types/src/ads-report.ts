/**
 * Reports of direct ads (docs/features/ads.md §Report this ad). Apart from ads.ts, which Home and the video page load:
 * only the report form and the admin need this.
 */
import { isAdSurface, type AdSurface, type AdText } from './ads.ts';

/** The reasons of "Report this ad", in the order the sheet shows them. */
export const AD_REPORT_REASONS = ['unsuitable', 'against_teachings', 'misleading', 'bad_link', 'other'] as const;
export type AdReportReason = (typeof AD_REPORT_REASONS)[number];

export const AD_REPORT_REASON_LABELS: Readonly<Record<AdReportReason, AdText>> = Object.freeze({
  unsuitable: { en: 'Not modest, or not suitable for teenagers', ar: 'غير محتشم أو لا يناسب المراهقين' },
  against_teachings: { en: 'Against Islamic teachings', ar: 'مخالف لتعاليم الإسلام' },
  misleading: { en: 'Misleading or a scam', ar: 'مضلِّل أو احتيالي' },
  bad_link: { en: 'The link is broken or unsafe', ar: 'الرابط معطّل أو غير آمن' },
  other: { en: 'Something else', ar: 'سبب آخر' },
});

export interface AdReportContent {
  reason: AdReportReason;
  surface: AdSurface | null;
  note: string;
}

/** The note of a report, at most. */
export const AD_REPORT_NOTE_MAX = 1000;

const AD_REPORT_TAG = /^\[ad ([a-z_]+)(?: ([a-z]+))?\](?:\n|$)/;

/**
 * The text of an ad's report as the reports table keeps it: what was chosen and where the ad was, in a first line of
 * its own, then the note. `readAdReport` takes it apart again.
 */
export const adReportText = (r: AdReportContent): string =>
  [`[ad ${r.reason}${r.surface ? ` ${r.surface}` : ''}]`, r.note].filter(Boolean).join('\n');

export function readAdReport(text: string | null | undefined): AdReportContent | null {
  const m = AD_REPORT_TAG.exec(text ?? '');
  if (!m || !(AD_REPORT_REASONS as readonly string[]).includes(m[1]!)) return null;
  return { reason: m[1] as AdReportReason, surface: isAdSurface(m[2]) ? m[2] : null, note: text!.slice(m[0].length) };
}
