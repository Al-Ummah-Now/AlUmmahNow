import { cardClass } from '@/components/ui';
import { HelpCard } from '@/components/help/HelpCard';
import type { HelpId } from '@/lib/help/ids';
import type { Translator } from '@/i18n/translate';
import type { SubscriberCounts, SubscriberStatus } from '@/lib/api/newsletter-types';
import { numberFormat } from '@al-ummah/shared-types';

export const STATUSES: SubscriberStatus[] = ['confirmed', 'pending', 'unsubscribed'];
const COUNT_HELP: Record<SubscriberStatus, HelpId> = { confirmed: 'newsletter.confirmed', pending: 'newsletter.pending', unsubscribed: 'newsletter.unsubscribed' };

export const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? '';
export const pageOf = (v: string) => Math.max(1, Math.floor(Number(v)) || 1);

/** The subscriber counts, from whichever list the tab loaded */
export function NewsletterCounts({ counts, t, locale }: { counts: SubscriberCounts | null; t: Translator; locale: string }) {
  if (!counts) return null;
  const number = (n: number) => numberFormat(locale).format(n);
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 mb-6" data-testid="newsletter-counts">
      {STATUSES.map((s) => (
        <HelpCard as="div" key={s} help={COUNT_HELP[s]} className={`${cardClass} !p-4`} data-status={s}>
          <dl>
            <dt className="text-sm text-fg-muted">{t(`newsletter.statuses.${s}`)}</dt>
            <dd className="text-2xl font-semibold text-fg tabular-nums">{number(counts[s])}</dd>
          </dl>
        </HelpCard>
      ))}
    </div>
  );
}
