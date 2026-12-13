/** Numbers as the jobs dashboard writes them, in the admin's language. */
import { formatCompact, formatDurationWords, formatMoney, formatPercent } from '@al-ummah/shared-types';
import type { Locale } from '@/i18n/config';

export const count = (locale: Locale, n: number): string => formatCompact(locale, n);
export const share = (locale: Locale, ratio: number): string => formatPercent(locale, ratio, { maximumFractionDigits: ratio < 0.1 ? 2 : 1 });
/** Less than a cent still shows: two digits that say something */
export const money = (locale: Locale, micros: number): string => {
  const usd = micros / 1_000_000;
  return formatMoney(locale, usd, 'USD', { currencyDisplay: 'narrowSymbol', ...(usd > 0 && usd < 0.01 ? { maximumSignificantDigits: 2 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 }) });
};
/** A wait: whole minutes from the first minute on */
export const wait = (locale: Locale, ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return formatDurationWords(locale, s < 60 ? s : s - (s % 60));
};
