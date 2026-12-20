import { getAdminSession } from '@/lib/auth';
import { canManageNewsletter } from '@/lib/roles';
import { getI18n } from '@/i18n/server';
import { type MessageKey } from '@/i18n/translate';
import { ErrorAlert, fieldClass, secondaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { listNewsletterSubscribers } from '@/lib/api/newsletter';
import type { SubscriberList, SubscriberStatus } from '@/lib/api/newsletter-types';
import { Select } from '@/components/select/Select';
import { EraseSubscriberButton } from '../NewsletterAdmin';
import { NewsletterCounts, STATUSES, one, pageOf } from '../shared';
import { TablePager } from '@/components/list/TablePager';
import { tablePageSize } from '@/lib/list/page-size-server';
import { TruncatedName } from '@/components/TruncatedName';
import { Tip } from '@/components/help/Tip';
import { CellTime, CellValue } from '@/components/list/Cell';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** Newsletter › Subscribers: the www sign-ups, searched by email and filtered by status, each erasable. */
export default async function NewsletterSubscribersPage({ searchParams }: PageProps) {
  const { t, locale } = await getI18n();
  const session = await getAdminSession();
  // The layout says when the admin may not manage the newsletter; no read is made for them
  if (!canManageNewsletter(session?.user.role)) return null;

  const params = await searchParams;
  const page = pageOf(one(params.page));
  const pageSize = await tablePageSize('newsletter.subscribers', params);
  const status = STATUSES.includes(one(params.status) as SubscriberStatus) ? (one(params.status) as SubscriberStatus) : undefined;
  const q = one(params.q).trim().slice(0, 200);

  let subscribers: SubscriberList | null = null;
  let loadError = '';
  try {
    subscribers = await listNewsletterSubscribers({ status, q: q || undefined, page, pageSize });
  } catch (error) {
    logger.error('[newsletter] Failed to load', { tab: 'subscribers', error: error instanceof Error ? error.message : String(error) });
    loadError = t('newsletter.loadFailed');
  }

  return (
    <div>
      <NewsletterCounts counts={subscribers?.counts ?? null} t={t} locale={locale} />

      {loadError && <ErrorAlert testId="newsletter-load-error">{loadError}</ErrorAlert>}

      {subscribers && (
        <section aria-labelledby="newsletter-subscribers-title" data-testid="newsletter-subscribers">
          <h2 id="newsletter-subscribers-title" className="sr-only">{t('newsletter.tabs.subscribers')}</h2>
          <form method="get" action="/newsletter/subscribers" className="flex flex-wrap items-end gap-3 mb-4" role="search" aria-label={t('newsletter.filters')}>
            <div>
              <label htmlFor="newsletter-q" className="block text-sm font-medium text-fg mb-1">{t('newsletter.search')}</label>
              <input id="newsletter-q" name="q" type="search" defaultValue={q} className={fieldClass} dir="ltr" data-testid="newsletter-q" />
            </div>
            <div>
              <label htmlFor="newsletter-status" className="block text-sm font-medium text-fg mb-1">{t('newsletter.cols.status')}</label>
              <Select id="newsletter-status" name="status" defaultValue={status ?? ''} className={fieldClass} data-testid="newsletter-status">
                <option value="">{t('newsletter.allStatuses')}</option>
                {STATUSES.map((s) => <option key={s} value={s}>{t(`newsletter.statuses.${s}`)}</option>)}
              </Select>
            </div>
            <button type="submit" className={`${secondaryButtonClass} !py-2`}>{t('newsletter.apply')}</button>
          </form>
          {subscribers.items.length === 0 ? (
            <p className="text-fg-muted" data-testid="newsletter-subscribers-empty">{q || status ? t('newsletter.subscribersNoMatch') : t('newsletter.subscribersEmpty')}</p>
          ) : (
            <div className="relative overflow-x-auto">
              <table role="table" className="w-full text-sm max-md:block">
                <caption className="sr-only">{t('newsletter.tabs.subscribers')}</caption>
                <thead role="rowgroup" className="max-md:hidden">
                  <tr role="row" className="text-fg-muted">
                    <th role="columnheader" scope="col" className="p-2 text-start font-medium">{t('newsletter.cols.email')}</th>
                    <th role="columnheader" scope="col" className="p-2 text-start font-medium">{t('newsletter.cols.language')}</th>
                    <th role="columnheader" scope="col" className="p-2 text-start font-medium">{t('newsletter.cols.status')}</th>
                    <th role="columnheader" scope="col" className="p-2 text-start font-medium">{t('newsletter.cols.confirmEmail')}</th>
                    <th role="columnheader" scope="col" className="p-2 text-start font-medium">{t('newsletter.cols.signedUp')}</th>
                    <th role="columnheader" scope="col" className="p-2 text-start font-medium"><span className="sr-only">{t('newsletter.cols.actions')}</span></th>
                  </tr>
                </thead>
                <tbody role="rowgroup" className="max-md:block">
                  {subscribers.items.map((s) => (
                    <tr role="row" key={s.id} className="border-t border-border max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-x-3 max-md:py-2" data-testid="newsletter-subscriber-row" data-status={s.status}>
                      <th role="rowheader" scope="row" className="p-2 text-start font-normal text-fg max-md:w-full max-md:min-w-0 max-md:max-w-full max-md:px-0 max-md:pb-1 md:break-all" dir="ltr">
                        {/* One token on a phone: an address longer than the row ends in an ellipsis, full on hover or tap */}
                        <span className="md:hidden"><TruncatedName name={s.email} /></span>
                        <span className="max-md:hidden">{s.email}</span>
                      </th>
                      <td role="cell" className="p-2 text-fg-muted max-md:p-0"><CellValue value={t(`newsletter.languages.${s.locale}`)} /></td>
                      <td role="cell" className="p-2 text-fg max-md:p-0"><CellValue value={t(`newsletter.statuses.${s.status}`)} /></td>
                      <td role="cell" className={`p-2 max-md:p-0 ${s.confirm_status ? '' : 'max-md:hidden'} ${s.confirm_status === 'failed' ? 'text-danger-fg' : 'text-fg-muted'}`} >
                        {s.confirm_status ? <Tip help="newsletter.confirm-status" detail={s.confirm_error ?? undefined}>{t(`newsletter.confirmStatuses.${s.confirm_status}` as MessageKey)}</Tip> : '—'}
                      </td>
                      <td role="cell" className="p-2 whitespace-nowrap text-fg-muted max-md:p-0"><CellTime value={s.created_at} /></td>
                      <td role="cell" className="p-2 text-end max-md:ms-auto max-md:p-0"><EraseSubscriberButton id={s.id} email={s.email} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <TablePager table="newsletter.subscribers" position={{ kind: 'page', page, total: subscribers.total }} pageSize={pageSize} shown={subscribers.items.length} />
        </section>
      )}
    </div>
  );
}
