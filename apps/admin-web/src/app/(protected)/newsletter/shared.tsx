import Link from '@/components/AppLink';
import { cardClass, linkClass } from '@/components/ui';
import { HelpCard } from '@/components/help/HelpCard';
import type { HelpId } from '@/lib/help/ids';
import type { Translator } from '@/i18n/translate';
import type { SubscriberCounts, SubscriberStatus } from '@/lib/api/newsletter-types';
import { numberFormat } from '@al-ummah/shared-types';

export const PAGE_SIZE = 25;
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

/** Previous / page N of M / next, kept on `base` (a path with its filters) */
export function Pager({ total, page, base, t, locale }: { total: number; page: number; base: string; t: Translator; locale: string }) {
  const number = (n: number) => numberFormat(locale).format(n);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (pages <= 1) return null;
  const href = (p: number) => `${base}${base.includes('?') ? '&' : '?'}page=${p}`;
  return (
    <nav aria-label={t('newsletter.pages')} className="flex items-center gap-4 mt-4 text-sm">
      {page > 1 ? <Link className={linkClass} href={href(page - 1)} rel="prev">{t('newsletter.prev')}</Link> : null}
      <span className="text-fg-muted">{t('newsletter.pageOf', { page: number(page), pages: number(pages) })}</span>
      {page < pages ? <Link className={linkClass} href={href(page + 1)} rel="next">{t('newsletter.next')}</Link> : null}
    </nav>
  );
}
