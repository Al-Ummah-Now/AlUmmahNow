/**
 * Reports of our own ads (docs/features/ads.md §Report this ad). Apart from ads.ts, which Home and the video page load:
 * only the report form and the admin need this.
 */
import { isAdSurface, type AdLanguage, type AdSurface, type AdText } from './ads.ts';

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
  again?: boolean;
}

/** The note of a report, at most. */
export const AD_REPORT_NOTE_MAX = 1000;

const AD_REPORT_TAG = /^\[ad ([a-z_]+)(?: (?!again\])([a-z]+))?( again)?\](?:\n|$)/;
/** SQL: a text whose tag says `again` (`description` of the reports table). Never true of a note: the tag comes first. */
export const AD_REPORT_AGAIN_SQL = "substr(description, 1, instr(description, ']')) LIKE '[ad % again]'";

/** What is told to the team with the first report, not with the fifth. */
export const AD_URGENT_REASONS: readonly AdReportReason[] = Object.freeze(['unsuitable', 'against_teachings'] as const);

/**
 * The text of an ad's report as the reports table keeps it: what was chosen and where the ad was, in a first line of
 * its own, then the note. `readAdReport` takes it apart again. `again`: that network already reported this version that
 * day, so it doesn't count towards the alert; nothing else about the network is kept.
 */
export const adReportText = (r: AdReportContent): string =>
  [`[ad ${r.reason}${r.surface ? ` ${r.surface}` : ''}${r.again ? ' again' : ''}]`, r.note].filter(Boolean).join('\n');

export function readAdReport(text: string | null | undefined): AdReportContent | null {
  const m = AD_REPORT_TAG.exec(text ?? '');
  if (!m || !(AD_REPORT_REASONS as readonly string[]).includes(m[1]!)) return null;
  return { reason: m[1] as AdReportReason, surface: isAdSurface(m[2]) ? m[2] : null, note: text!.slice(m[0].length), ...(m[3] ? { again: true } : {}) };
}

/** What is kept as the reason of a stop or a refusal when nobody wrote one; shown as its label. */
export const AD_REASON_CODES = ['after_report', 'link_failed'] as const;
export type AdReasonCode = (typeof AD_REASON_CODES)[number];

export const AD_REASON_CODE_LABELS: Readonly<Record<AdReasonCode, AdText>> = Object.freeze({
  after_report: { en: 'After a report', ar: 'بعد بلاغ' },
  link_failed: { en: 'Its link no longer works', ar: 'لم يعد رابطه يعمل' },
});

/** The reason of a stop or a refusal in words: what the admin wrote, or the label of a code. */
export const adReasonText = (reason: string, lang: AdLanguage): string =>
  (AD_REASON_CODES as readonly string[]).includes(reason) ? AD_REASON_CODE_LABELS[reason as AdReasonCode][lang] : reason;
