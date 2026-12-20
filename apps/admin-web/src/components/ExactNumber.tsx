'use client';

/**
 * Numbers that are shown shorter than they are, with the exact value one hover or tap away (the
 * shared Tip, never the browser's title tooltip):
 *
 * - CompactCount: a count from 1,000 on is compact and cut, never grouped or a long run of digits
 *   ("182.3K", «١٨٢٫٣ ألف», «٥٠٠ ألف», «١٫٢ م»; Arabic number rule, owner 2026-11-21), with the exact
 *   count as its tooltip. Under 1,000 it is the number itself, with no tooltip. Table cells keep
 *   the exact `formatNumber` (see `formatStat`).
 * - Money: US dollars with two decimals, always ("$2.00", "$1.27", «١٫٢٧ دولار أمريكي»); when cents
 *   cut a smaller part off ($1.2734, a $0.000513 price) the exact amount is the tooltip.
 *
 * Inside a link, button or label (`inControl`) there is no tooltip: a tooltip cannot sit inside
 * another control. Outside the admin's i18n provider (a component rendered alone) it is the text alone.
 */
import { formatCompact, formatMoney } from '@al-ummah/shared-types';
import { useOptionalLocale } from '@/i18n/I18nProvider';
import { formatNumber } from '@/i18n/translate';
import { Tip } from '@/components/help/Tip';

interface Shared {
  /** Inside a link, button or label: no tooltip. */
  inControl?: boolean;
  className?: string;
  testId?: string;
}

/** A count: exact under 1,000, compact and cut from 1,000 on, the exact count in the tooltip. */
export function CompactCount({ value, beforeNoun = false, inControl = false, className, testId }: Shared & {
  value: number;
  /** A noun follows the number («ألفا حرف», «١٢ ألف حرف»); standing alone it is «١٢ ألفًا». */
  beforeNoun?: boolean;
}) {
  const context = useOptionalLocale();
  const locale = context ?? 'en';
  const safe = Number.isFinite(value) ? value : 0;
  if (Math.abs(safe) < 1000) {
    return <span className={className} data-testid={testId} data-exact={safe}>{formatNumber(safe, locale)}</span>;
  }
  const shown = formatCompact(locale, safe, 1, { beforeNoun });
  if (inControl || context === null) return <span className={className} data-testid={testId} data-exact={safe}>{shown}</span>;
  return <Tip text={formatNumber(safe, locale)} className={className} data-testid={testId} data-exact={safe}>{shown}</Tip>;
}

/** Whether cents alone show `amount` as it is ($1.27 does, $1.2734 does not). */
export function moneyHasSubCents(amount: number): boolean {
  const cents = amount * 100;
  return Math.abs(cents - Math.round(cents)) > 1e-6;
}

/** US dollars to the cent; a smaller part (up to six places) is in the tooltip. */
export function Money({ value, inControl = false, className, testId }: Shared & { value: number }) {
  const context = useOptionalLocale();
  const locale = context ?? 'en';
  const safe = Number.isFinite(value) ? value : 0;
  const shown = formatMoney(locale, safe);
  if (!moneyHasSubCents(safe) || inControl || context === null) {
    return <span className={className} data-testid={testId} data-exact={safe}>{shown}</span>;
  }
  const exact = formatMoney(locale, safe, 'USD', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  return <Tip text={exact} className={className} data-testid={testId} data-exact={safe}>{shown}</Tip>;
}
