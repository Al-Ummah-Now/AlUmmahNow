import Link from '@/components/AppLink';
import { LocalTime } from '@/components/LocalTime';
import { Sep } from '@/components/Sep';
import { linkClass } from '@/components/ui';
import type { NeedsActionCauseList } from '@/lib/api/error-groups-types';
import { formatNumber, translateDynamic, type Translator } from '@/i18n/translate';
import { pageStart, type Locale } from '@/i18n/config';
import { canManageErrors } from '@/lib/roles';
import { CauseActions } from './CauseActions';
import { RawDetails } from './RawDetails';
import { NeedsActionItemButtons } from './[id]/NeedsActionItemButtons';
import { CAUSES_PAGE_SIZE, errorsHref, groupItemsHref, reporterLabel, type ErrorListFilters } from './filters';
import { itemActionsFor, itemHref } from './permissions';
import { ErrorStatusChip, TestChip, appName, environmentName } from './ui';
import { needsActionReason, needsActionTitle, retryResultText } from './needs-action-copy';

import { Tip } from '@/components/help/Tip';
const pagerClass =
  'px-4 py-2 bg-surface border border-border text-fg rounded hover:bg-surface-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-focus';
const chipClass = 'px-2 py-0.5 text-xs rounded bg-surface-2 border border-border text-fg-muted whitespace-nowrap';

/**
 * The Needs action tab (#2198): one notice per cause, however many items it hit, with its count,
 * first and last seen, the latest Retry result (the history is the group's activity), Retry all and
 * Dismiss all, and its newest items under a disclosure; the group page pages through all of them.
 */
export function NeedsActionCauses({ data, filters, role, t, locale, webOrigin }: { data: NeedsActionCauseList; filters: ErrorListFilters; role: string | undefined; t: Translator; locale: Locale; webOrigin: string }) {
  const start = pageStart(locale);
  const totalPages = Math.max(1, Math.ceil(data.total / CAUSES_PAGE_SIZE));
  const manage = canManageErrors(role);
  return (
    <section aria-labelledby="causes-heading" data-testid="needs-action-causes" data-causes={data.total} data-items={data.items}>
      <div className="mb-4">
        <h2 id="causes-heading" className="text-lg font-semibold text-fg">
          {t('errorsPage.causesHeading')}
        </h2>
        <p className="text-sm text-fg-muted mt-1" data-testid="needs-action-summary">
          <span className="font-medium text-fg">{t('errorsPage.causeCount', { count: data.total })}</span>
          <Sep locale={locale} />
          {t('errorsPage.itemCount', { count: data.items })}
        </p>
        <p className="text-sm text-fg-muted mt-1">{t('errorsPage.causesCaption')}</p>
      </div>
      <ul className="space-y-4">
        {data.causes.map((cause) => {
          const title = needsActionTitle(t, locale, cause.title);
          const reason = needsActionReason(t, { source: cause.source, title: cause.title, reason: cause.reason });
          const causeId = cause.cause_key ?? 'none';
          return (
            <li
              key={`${cause.group_id}:${causeId}`}
              className="bg-surface border border-border rounded-lg p-4 md:p-5"
              data-testid="cause-row"
              data-group-id={cause.group_id}
              data-cause={causeId}
              data-items={cause.items}
            >
              <div className="min-w-0">
                <Link href={groupItemsHref(cause.group_id, causeId)} className={`${linkClass} font-semibold text-base break-words`} data-testid="cause-title">
                  <span dir="auto" style={{ textAlign: start }}>{title}</span>
                </Link>
                {/* The count reads with its title, on the reader's side, not across the card */}
                <p className="mt-1 text-sm text-fg-muted" style={{ textAlign: start }}>
                  <span className="text-lg font-bold text-fg tabular-nums" data-testid="cause-count">{formatNumber(cause.items, locale)}</span>{' '}
                  {t('errorsPage.causeAffectedLabel', { count: cause.items })}
                </p>
                <p className="mt-1 text-sm text-fg break-words" style={{ textAlign: start }} data-testid="cause-reason">
                  <span className="text-fg-muted">{t('errorsPage.causeReason')}: </span>
                  {reason.text}
                </p>
                {reason.raw && <RawDetails label={t('needsActionCopy.details')} text={reason.raw} testId="cause-reason-details" />}
                <div className="flex flex-wrap gap-2 mt-2">
                  <span className={chipClass}>{appName(t, cause.app)}</span>
                  <span className={chipClass}>{environmentName(t, cause.environment)}</span>
                  <span className={chipClass}>{translateDynamic(t, 'itemSource', cause.source)}</span>
                  {!!cause.test && <TestChip label={t('errorsPage.test')} />}
                </div>
              </div>

              <dl className="mt-3 grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
                <div>
                  <dt className="text-fg-muted">{t('errorsPage.firstSeen')}</dt>
                  <dd className="text-fg"><LocalTime value={cause.first_seen} withTime /></dd>
                </div>
                <div>
                  <dt className="text-fg-muted">{t('errorsPage.lastSeen')}</dt>
                  <dd className="text-fg"><LocalTime value={cause.last_seen} withTime /></dd>
                </div>
                {cause.last_attempt_result && (
                  <div className="col-span-2" data-testid="cause-latest-retry">
                    <dt className="text-fg-muted">{t('errorsPage.causeLatestRetry')}</dt>
                    <dd className="text-fg break-words">
                      <Tip help="errors.retry-result" detail={cause.last_attempt_result}>{retryResultText(t, cause.last_attempt_result)}</Tip>
                      {cause.last_attempt_at && (
                        <span className="text-fg-muted">
                          <Sep locale={locale} />
                          <LocalTime value={cause.last_attempt_at} withTime />
                        </span>
                      )}
                      <Sep locale={locale} />
                      <Link href={`/errors/${encodeURIComponent(cause.group_id)}#activity-heading`} className={linkClass} data-testid="cause-history">
                        {t('errorsPage.causeHistory')}
                      </Link>
                    </dd>
                  </div>
                )}
              </dl>

              <div className="mt-3 flex flex-wrap items-center gap-3">
                {manage && <CauseActions groupId={cause.group_id} cause={cause.cause_key} canRetry={cause.retryable > 0} />}
                {cause.retrying > 0 && (
                  <span className="text-sm text-fg-muted" data-testid="cause-retrying">{t('errorsPage.causeRetrying', { count: cause.retrying })}</span>
                )}
              </div>

              <details className="mt-3 group/affected" data-testid="cause-affected">
                <summary className={`${linkClass} cursor-pointer text-sm w-fit`}>{t('errorsPage.causeShowAffected')}</summary>
                <ul className="mt-2 divide-y divide-border border border-border rounded">
                  {cause.preview.map((item) => {
                    const href = itemHref(item, webOrigin, locale);
                    const buttons = itemActionsFor(role, item);
                    const label = item.item_id ?? item.item_key;
                    return (
                      <li key={item.id} className="p-3 flex flex-wrap items-center justify-between gap-3" data-testid="cause-item" data-item-id={item.id}>
                        <div className="min-w-0">
                          <p className="text-sm">
                            {href ? (
                              <a href={href} className={`${linkClass} font-mono break-all`} dir="ltr" {...(href.startsWith('http') ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>
                                {label}
                              </a>
                            ) : (
                              <code className="font-mono text-fg break-all" dir="ltr">{label}</code>
                            )}
                          </p>
                          <p className="text-xs text-fg-muted mt-1">
                            <LocalTime value={item.updated_at} withTime />
                            {item.last_attempt_result && (
                              <>
                                <Sep locale={locale} />
                                <Tip help="errors.retry-result" detail={item.last_attempt_result}>{retryResultText(t, item.last_attempt_result)}</Tip>
                              </>
                            )}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {/* Every listed item is open; only "retrying" says something (an "Open" chip read as a button) */}
                          {item.status !== 'open' && <ErrorStatusChip status={item.status} label={translateDynamic(t, 'itemStatus', item.status)} testId="cause-item-status" help="errors.item-status" />}
                          {buttons.length > 0 && <NeedsActionItemButtons id={item.id} actions={buttons} retryLabel={reporterLabel(item.retry_label, locale)} />}
                        </div>
                      </li>
                    );
                  })}
                </ul>
                <p className="mt-2 text-sm">
                  <Link href={groupItemsHref(cause.group_id, causeId)} className={linkClass} data-testid="cause-open-all">
                    {cause.items > cause.preview.length ? t('errorsPage.causeOpenAll', { count: formatNumber(cause.items, locale) }) : t('errorsPage.causeOpenGroup')}
                  </Link>
                </p>
              </details>
            </li>
          );
        })}
      </ul>

      {totalPages > 1 && (
        <nav aria-label={t('errorsPage.causesPaginationLabel')} className="flex justify-center items-center gap-2 mt-6">
          {filters.page > 1 && (
            <Link href={errorsHref({ ...filters, page: filters.page - 1 })} className={pagerClass} rel="prev">
              {t('errorsPage.previous')}
            </Link>
          )}
          <span className="px-4 py-2 text-fg-muted" aria-current="page">
            {t('errorsPage.pageOf', { page: filters.page, total: totalPages })}
          </span>
          {filters.page < totalPages && (
            <Link href={errorsHref({ ...filters, page: filters.page + 1 })} className={pagerClass} rel="next">
              {t('errorsPage.next')}
            </Link>
          )}
        </nav>
      )}
    </section>
  );
}
