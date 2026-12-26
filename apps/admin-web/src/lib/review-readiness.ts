/** What is missing before the check of videos may hold them, in words: on its settings page and in the dialog that asks. */
import { formatPercent, type ReviewReadiness } from '@al-ummah/shared-types';
import type { Locale } from '@/i18n/config';
import type { Translator } from '@/i18n/translate';

type Need = ReviewReadiness['needs'][number];

/** The `readiness` of admin-api's `not_ready` answer, wherever its error puts it. */
export function readinessOf(body: Record<string, unknown> | undefined): ReviewReadiness | undefined {
  const inner = [body, body?.error, body?.details].find((b): b is Record<string, unknown> => !!b && typeof b === 'object' && 'readiness' in b);
  const found = inner?.readiness as ReviewReadiness | undefined;
  return Array.isArray(found?.needs) ? found : undefined;
}

/** "64 (at least 100)", "3.1% (at most 2%)", "Nothing to measure yet" */
export function needValue(t: Translator, locale: Locale, need: Need): string {
  if (need.have === null) return t('review.ready.nothingYet');
  if (need.key === 'pictures_measured') return t(need.have ? 'review.ready.yesIs' : 'review.ready.noIs');
  if (need.key === 'held_answered' && need.need === 0) return t('review.ready.noneHeld');
  if (need.key === 'missed_severe') return t('review.ready.noneAllowed', { have: need.have });
  if (need.key === 'held_answered') return t('review.ready.of', { have: need.have, need: need.need });
  // One decimal: a share just over its limit must not read the same as the limit
  const say = (n: number) => (need.key.endsWith('_share') ? formatPercent(locale, n, { maximumFractionDigits: 1 }) : n);
  return t(need.atMost ? 'review.ready.atMost' : 'review.ready.atLeast', { have: say(need.have), need: say(need.need) });
}

export const needLine = (t: Translator, locale: Locale, need: Need): string => `${t(`review.ready.need.${need.key}`)}: ${needValue(t, locale, need)}`;
