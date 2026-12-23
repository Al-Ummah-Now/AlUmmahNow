import type { Locale } from '@/i18n/config';
import type { Translator } from '@/i18n/translate';
import { formatMoney } from '@al-ummah/shared-types';

/** What the checks cost: "less than $0.01" for a small amount, so something that was spent never reads as nothing. */
export function smallMoney(t: Translator, locale: Locale, usd: number): string {
  return usd > 0 && usd < 0.01 ? t('review.costUnderCent') : formatMoney(locale, usd);
}
