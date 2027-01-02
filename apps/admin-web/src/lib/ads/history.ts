/** The values of the Ads history in words: what the audit log keeps as codes, numbers and lists. */
import { AD_LANGUAGE_LABELS, AD_LINK_PROBLEMS, AD_PLATFORM_LABELS, AD_SPONSOR_KINDS, AD_SURFACE_LABELS, AD_UNUSUAL_WHY, AD_WEIGHT_LABELS, dateTimeFormat, type AdText } from '@al-ummah/shared-types';
import type { Locale } from '@/i18n/config';
import { createTranslator, formatNumber, type MessageKey } from '@/i18n/translate';

const LISTS: Readonly<Record<string, Readonly<Record<string, AdText>>>> = { surfaces: AD_SURFACE_LABELS, platforms: AD_PLATFORM_LABELS, languages: AD_LANGUAGE_LABELS };

export const LINK_PROBLEMS: readonly string[] = [...AD_LINK_PROBLEMS, 'not_public', 'dns_failed', 'too_many_redirects', 'unreachable'];
/** Why the daily check could not open an approved link. Here and not in `model.ts`: the history is on pages that must stay light. */
export const adsLinkKey = (problem: string): MessageKey => `ads.problems.${LINK_PROBLEMS.includes(problem) ? problem : 'unreachable'}` as MessageKey;

/** Null for what reads as it is (names, texts, links). */
export function adsDetailText(key: string, value: unknown, locale: Locale): string | null {
  const t = createTranslator(locale);
  const labels = Object.hasOwn(LISTS, key) ? LISTS[key] : undefined;
  if (labels && Array.isArray(value)) return value.map((v) => labels[String(v)]?.[locale] ?? String(v)).join(t('common.listSep'));
  if (value === null) return t('content.none');
  if (key === 'weight') return (AD_WEIGHT_LABELS as Readonly<Record<string, AdText>>)[String(value)]?.[locale] ?? null;
  if ((key === 'version' || key === 'count' || key === 'compared') && typeof value === 'number') return formatNumber(value, locale);
  if (typeof value !== 'string') return null;
  if ((key === 'kind' || key === 'sponsorKind') && (AD_SPONSOR_KINDS as readonly string[]).includes(value)) return t(`ads.sponsors.kinds.${value}` as MessageKey);
  // A day that was counted unusually often
  if (key === 'platform') return Object.hasOwn(AD_PLATFORM_LABELS, value) ? AD_PLATFORM_LABELS[value as keyof typeof AD_PLATFORM_LABELS][locale] : null;
  if (key === 'counted') return t(value === 'opened' ? 'ads.results.opened' : 'ads.results.shown');
  if (key === 'why' && (AD_UNUSUAL_WHY as readonly string[]).includes(value)) return t(`ads.unusual.why.${value}` as MessageKey);
  // A day, not a moment: the same one wherever it is read
  if ((key === 'firstDay' || key === 'lastDay' || key === 'day') && /^\d{4}-\d\d-\d\d$/.test(value)) return dateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${value}T00:00:00Z`));
  // Two pictures are told apart by the start of their name
  if (key === 'imageKey') return /([0-9a-f]{6})[0-9a-f]*\.jpg$/.exec(value)?.[1] ?? null;
  return null;
}
