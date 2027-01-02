/** The Ads page without React: the form's values, a refusal in words, and how a schedule reads. */
import { AD_PRIORITY_LABELS, AD_SURFACE_LABELS, dateTimeFormat, type AdMedia, type AdPriority, type AdSurface, type AdText, type AdView } from '@al-ummah/shared-types';
import type { Locale } from '@/i18n/config';
import en from '@/i18n/messages/ads.en';
import { createTranslator, type MessageKey, type Translator } from '@/i18n/translate';
import type { ActionResult } from '@/lib/api/errors';

export type { AdMedia };
export type AdsResult<T> = ActionResult<T> & { fields?: Record<string, string> };
export type AdsFailure = Extract<AdsResult<unknown>, { ok: false }>;

export interface AdFormValues {
  media: AdMedia | null;
  link: string;
  surfaces: AdSurface[];
  firstDay: string;
  lastDay: string;
  priority: AdPriority;
}

export const adFormOf = (ad?: AdView): AdFormValues => ({ media: ad?.media ?? null, link: ad?.link ?? '', surfaces: ad?.surfaces ?? ['home', 'watch'], firstDay: ad?.firstDay ?? '', lastDay: ad?.lastDay ?? '', priority: ad?.priority ?? 'normal' });

/** The name on the card before it is saved: the link's domain. An app's page in a store gets the app's name on save. */
export function adLinkName(link: string): string {
  try {
    return new URL(link).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** What is wrong with one field. */
export const adsProblemKey = (code: string): MessageKey => `ads.problems.${Object.hasOwn(en.problems, code) ? code : 'invalid'}` as MessageKey;

/** What is wrong with which field of the form. Empty: it is about none of them. */
export const adsProblems = (failure: AdsFailure): Record<string, string> => failure.fields ?? (failure.code && Object.hasOwn(en.problems, failure.code) ? { media: failure.code } : {});

/** A refusal in one sentence. */
export function adsErrorText(failure: AdsFailure, t: Translator): string {
  const [problem] = Object.values(adsProblems(failure));
  if (problem) return t(adsProblemKey(problem));
  if (failure.status === 401) return t('ads.errors.signed_out');
  return t(`ads.errors.${failure.code && Object.hasOwn(en.errors, failure.code) ? failure.code : 'failed'}` as MessageKey);
}

/** "Jan 5 – Feb 4, 2027", "From Jan 5, 2027", "Until Feb 4, 2027" or "Always". */
export function adScheduleText({ firstDay, lastDay }: Pick<AdView, 'firstDay' | 'lastDay'>, locale: Locale): string {
  const t = createTranslator(locale);
  const format = dateTimeFormat(locale, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const at = (day: string) => new Date(`${day}T00:00:00Z`);
  if (firstDay && lastDay) return format.formatRange(at(firstDay), at(lastDay));
  if (firstDay) return t('ads.from', { day: format.format(at(firstDay)) });
  return lastDay ? t('ads.until', { day: format.format(at(lastDay)) }) : t('ads.always');
}

/** A detail of an ad in the audit log in words; null for what reads as it is. */
export function adsDetailText(key: string, value: unknown, locale: Locale): string | null {
  const t = createTranslator(locale);
  if (value === null) return t('content.none');
  if (key === 'surfaces' && Array.isArray(value)) return value.map((v) => (AD_SURFACE_LABELS as Record<string, AdText>)[String(v)]?.[locale] ?? String(v)).join(t('common.listSep'));
  if (typeof value !== 'string') return null;
  if (key === 'priority') return (AD_PRIORITY_LABELS as Record<string, AdText>)[value]?.[locale] ?? null;
  if (key === 'problem') return t(adsProblemKey(value));
  // A day, not a moment: the same one wherever it is read
  if ((key === 'firstDay' || key === 'lastDay') && /^\d{4}-\d\d-\d\d$/.test(value)) return dateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${value}T00:00:00Z`));
  // Two files are told apart by the start of their name
  return key === 'media' ? (/([0-9a-f]{6})[0-9a-f]*\.\w+$/.exec(value)?.[1] ?? null) : null;
}
