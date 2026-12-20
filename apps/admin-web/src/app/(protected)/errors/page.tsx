import Link from '@/components/AppLink';
import { LocalTime } from '@/components/LocalTime';
import { redirect } from 'next/navigation';
import { findErrorRef, getErrorCounts, getErrorFacets, listErrorGroups, listNeedsActionCauses } from '@/lib/api/admin';
import { getAdminSession } from '@/lib/auth';
import { canReadErrors, canReadOps, canUseProcessing } from '@/lib/roles';
import { formatNumber, translateDynamic } from '@/i18n/translate';
import { ErrorAlert, linkClass } from '@/components/ui';
import { loadErrorsSection } from './load-section';
import { SectionLoadError } from '@/components/SectionLoadError';
import { Tip } from '@/components/help/Tip';
import { ErrorFilterBar } from './ErrorFilterBar';
import { FailuresSections, hasFailures, loadFailures } from './FailuresSections';
import { ERRORS_PAGE_SIZE, allErrorsBadgeCount, errorCausesQuery, errorGroupsQuery, errorsHref, hasErrorFilters, isQuiet, needsActionBadgeCount, parseErrorFilters, searchedRef } from './filters';
import { NeedsActionCauses } from './NeedsActionCauses';
import { ErrorStatusChip, Sparkline, TestChip, appName, environmentName, errorTitle } from './ui';
import { needsActionTitle } from './needs-action-copy';
import { LiveRefresh } from '@/components/LiveRefresh';

import { Sep } from '@/components/Sep';
import { getI18nWithRetention } from '@/lib/retention-params';
import { pageBrand } from '@/lib/brand';
export const dynamic = 'force-dynamic';

/** Public videos site, for items that point at a video (same config as the group page). */
/** The brand's main site, for links to what an error is about */
const webOrigin = (): string => process.env.NEXT_PUBLIC_MAIN_SITE_URL || `https://${pageBrand().site}`;

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const thClass = 'text-start px-4 py-3 text-fg-muted font-medium whitespace-nowrap';
const pagerClass =
  'px-4 py-2 bg-surface border border-border text-fg rounded hover:bg-surface-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-focus';
const tabClass = 'inline-flex items-center gap-2 px-4 py-2 -mb-px border-b-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded-t';

export default async function ErrorsPage({ searchParams }: PageProps) {
  const filters = parseErrorFilters(await searchParams);
  const { t, locale } = await getI18nWithRetention();
  const session = await getAdminSession();

  const role = session?.user.role;
  const readErrors = canReadErrors(role);
  if (!readErrors && !canUseProcessing(role)) {
    return <ErrorAlert testId="errors-no-access">{t('errorsPage.noAccess')}</ErrorAlert>;
  }

  // Without errors:read (videos:processing only) the page is just the failed uploads and processing checks
  if (!readErrors) {
    const failures = await loadFailures(role, filters.deadLetterPage);
    return (
      <div className="space-y-8">
        <LiveRefresh topics={['uploads']} />
        <div>
          <h1 className="text-3xl font-bold text-fg">{t('errorsPage.title')}</h1>
          <p className="text-fg-muted mt-1">{t('errorsPage.subtitle')}</p>
        </div>
        <FailuresSections failures={failures} filters={filters} t={t} locale={locale} />
      </div>
    );
  }

  // A pasted reference (ERR-XXXX-XXXX) jumps straight to its group
  const ref = searchedRef(filters);
  const groupId = ref ? await loadErrorsSection('reference lookup', async () => (await findErrorRef(ref)) ?? false) : null;
  if (groupId && ref) redirect(`/errors/${encodeURIComponent(groupId)}?ref=${encodeURIComponent(ref)}`);

  // Needs action lists causes (#2198); All errors lists groups
  const [data, causes, counts, facets, failures] = await Promise.all([
    filters.needsAction ? Promise.resolve(null) : loadErrorsSection('error groups', () => listErrorGroups(errorGroupsQuery(filters))),
    filters.needsAction ? loadErrorsSection('needs-action causes', () => listNeedsActionCauses(errorCausesQuery(filters))) : Promise.resolve(null),
    loadErrorsSection('error counts', getErrorCounts),
    loadErrorsSection('error filters', getErrorFacets),
    filters.needsAction ? loadFailures(role, filters.deadLetterPage) : Promise.resolve(null),
  ]);
  const otherFailures = !!failures && hasFailures(failures);
  const totalPages = data ? Math.max(1, Math.ceil(data.total / ERRORS_PAGE_SIZE)) : 0;
  // Badges count causes, not items; the All errors badge leaves quiet groups out (#2198)
  const openCauses = needsActionBadgeCount(counts);
  const newRecent = allErrorsBadgeCount(counts);
  const now = Date.now();

  return (
    <div>
      <LiveRefresh topics={['errors', 'uploads']} />
      <div className="mb-6">
        <h1 className="text-3xl font-bold text-fg">{t('errorsPage.title')}</h1>
        <p className="text-fg-muted mt-1">
          {t('errorsPage.subtitle')}
          {data && (
            <span data-testid="errors-total" data-total={data.total}>
              <Sep />
              {t('errorsPage.totalCount', { count: data.total })}
            </span>
          )}
          {causes && (
            <span data-testid="errors-total" data-total={causes.total}>
              <Sep />
              {t('errorsPage.causeCount', { count: causes.total })}
            </span>
          )}
        </p>
        {canReadOps(role) && (
          <p className="mt-1 text-sm">
            <Link href="/operations" className={linkClass} data-testid="errors-operations-link">{t('operations.openLink')}</Link>
          </p>
        )}
      </div>

      <nav aria-label={t('errorsPage.tabsLabel')} className="flex gap-2 border-b border-border mb-6">
        <Link
          href={errorsHref({ ...filters, needsAction: false, page: 1 })}
          aria-current={!filters.needsAction ? 'page' : undefined}
          className={`${tabClass} ${!filters.needsAction ? 'border-accent text-fg font-medium' : 'border-transparent text-fg-muted hover:text-fg'}`}
          data-testid="errors-tab-all"
        >
          {t('errorsPage.tabAll')}
          {counts && newRecent > 0 && <span className="text-xs rounded-full bg-surface-2 border border-border px-2" data-help-exempt="a count inside a tab link: the tab names what it counts" data-testid="errors-tab-all-count">{formatNumber(newRecent, locale)}</span>}
        </Link>
        <Link
          href={errorsHref({ ...filters, needsAction: true, page: 1 })}
          aria-current={filters.needsAction ? 'page' : undefined}
          className={`${tabClass} ${filters.needsAction ? 'border-accent text-fg font-medium' : 'border-transparent text-fg-muted hover:text-fg'}`}
          data-testid="errors-tab-needs-action"
          data-count={openCauses}
          data-items={counts?.openActions ?? 0}
        >
          {t('errorsPage.tabNeedsAction')}
          {openCauses > 0 && (
            <span className="text-xs rounded-full bg-accent text-on-accent px-2" data-help-exempt="a count inside a tab link: its screen reader text says what it counts">
              <span aria-hidden="true">{formatNumber(openCauses, locale)}</span>
              <span className="sr-only">{t('errorsPage.needsActionBadge', { causes: openCauses })}</span>
            </span>
          )}
        </Link>
      </nav>

      {!counts && <SectionLoadError testId="errors-counts-error" message={t('errorsPage.countsLoadFailed')} retry={t('common.retry')} />}
      {!facets && <SectionLoadError testId="errors-facets-error" message={t('errorsPage.facetsLoadFailed')} retry={t('common.retry')} />}
      <div className="mb-6">
        <ErrorFilterBar filters={filters} facets={facets} active={hasErrorFilters(filters)} />
      </div>

      {ref && groupId === null && <SectionLoadError testId="errors-ref-error" message={t('errorsPage.refLoadFailed')} retry={t('common.retry')} />}
      {ref && groupId === false && (
        <div role="status" className="bg-surface-2 border border-border text-fg px-4 py-3 rounded mb-6" data-testid="errors-ref-missing">
          {t('errorsPage.refNotFound', { ref })}
        </div>
      )}

      {((filters.needsAction && !causes) || (!filters.needsAction && !data)) && <SectionLoadError testId="errors-error" message={t('errorsPage.loadFailed')} retry={t('common.retry')} />}

      {causes && causes.causes.length === 0 && !(otherFailures && !hasErrorFilters(filters)) && (
        <div data-help-exempt="an empty state: its text says there is nothing to show" className="bg-surface border border-border rounded-lg p-8 text-center text-fg-muted" data-testid="errors-empty">
          {hasErrorFilters(filters) ? t('errorsPage.empty') : t('errorsPage.emptyNeedsAction')}
        </div>
      )}
      {causes && causes.causes.length > 0 && <NeedsActionCauses data={causes} filters={filters} role={role} t={t} locale={locale} webOrigin={webOrigin()} />}

      {data && data.groups.length === 0 && (
        <div data-help-exempt="an empty state: its text says there is nothing to show" className="bg-surface border border-border rounded-lg p-8 text-center text-fg-muted" data-testid="errors-empty">
          {t('errorsPage.empty')}
        </div>
      )}

      {data && data.groups.length > 0 && (
        <>
          <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
            <table className="w-full" data-testid="errors-table">
              <caption className="sr-only">{t('errorsPage.tableCaption')}</caption>
              <thead className="bg-surface-2">
                <tr>
                  <th scope="col" className={thClass}>{t('errorsPage.colError')}</th>
                  <th scope="col" className={thClass}>{t('errorsPage.colTrend')}</th>
                  <th scope="col" className={thClass}>{t('errorsPage.colStatus')}</th>
                  <th scope="col" className={`${thClass} text-end`}>{t('errorsPage.colEvents')}</th>
                  <th scope="col" className={`${thClass} text-end`}>{t('errorsPage.colUsers')}</th>
                  <th scope="col" className={thClass}>{t('errorsPage.colSeen')}</th>
                  <th scope="col" className={thClass}>{t('errorsPage.colRelease')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {data.groups.map((g) => {
                  const title = errorTitle(g);
                  const localizedTitle = needsActionTitle(t, locale, title);
                  const total14 = g.daily.reduce((a, b) => a + b, 0);
                  return (
                    <tr key={g.id} className="hover:bg-surface-hover" data-testid="errors-row" data-group-id={g.id} data-status={g.status}>
                      <td className="px-4 py-4 align-top">
                        {/* No wider than a phone: the table scrolls sideways, and in Arabic it opens at its right
                            edge, so a wider cell put the start of an English title out of view */}
                        <div className="max-w-[calc(100vw-6rem)] md:max-w-md">
                          <Link href={`/errors/${encodeURIComponent(g.id)}`} className={`${linkClass} font-medium`} aria-label={t('errorsPage.openGroup', { message: localizedTitle })} data-testid="error-group-row">
                            <span className="block truncate" dir={localizedTitle === title ? 'ltr' : 'auto'}>
                              {localizedTitle}
                            </span>
                          </Link>
                          <span className="flex flex-wrap gap-x-2 gap-y-1 text-xs text-fg-subtle mt-1">
                            <span>{appName(t, g.app)}</span>
                            <span>{environmentName(t, g.environment)}</span>
                            {g.culprit && (
                              <span className="font-mono truncate max-w-full md:max-w-xs" dir="ltr">
                                {g.culprit}
                              </span>
                            )}
                            {g.open_actions > 0 && (
                              <span className="text-danger-fg font-medium" data-testid="errors-row-open-actions">
                                {t('errorsPage.openItems', { count: g.open_actions })}
                              </span>
                            )}
                            {!!g.test && <TestChip label={t('errorsPage.test')} />}
                            {isQuiet(g, now) && (
                              <Tip help="errors.quiet" className="px-2 py-0.5 rounded bg-surface-2 border border-border text-fg-muted" data-testid="errors-row-quiet">
                                {t('errorsPage.quiet')}
                              </Tip>
                            )}
                          </span>
                        </div>
                      </td>
                      <td className="px-4 py-4 align-top">
                        <Sparkline values={g.daily} label={t('errorsPage.sparkline', { count: total14 })} rtl={locale === 'ar'} />
                      </td>
                      <td className="px-4 py-4 align-top">
                        <ErrorStatusChip status={g.status} label={translateDynamic(t, 'errorStatus', g.status)} help="errors.status" />
                      </td>
                      <td className="px-4 py-4 align-top text-end tabular-nums">{formatNumber(g.occurrences, locale)}</td>
                      <td className="px-4 py-4 align-top text-end tabular-nums">{formatNumber(g.users, locale)}</td>
                      <td className="px-4 py-4 align-top text-sm text-fg-muted whitespace-nowrap">
                        <LocalTime value={g.first_seen} withTime className="block" />
                        <LocalTime value={g.last_seen} withTime className="block text-fg" />
                      </td>
                      <td className="px-4 py-4 align-top text-sm font-mono text-fg-muted" dir="ltr">
                        {g.last_release ?? '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {totalPages > 1 && (
            <nav aria-label={t('errorsPage.paginationLabel')} className="flex justify-center items-center gap-2 mt-6">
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
        </>
      )}
      {failures && (
        <div className="space-y-8 mt-8">
          <FailuresSections failures={failures} filters={filters} t={t} locale={locale} />
        </div>
      )}
    </div>
  );
}
