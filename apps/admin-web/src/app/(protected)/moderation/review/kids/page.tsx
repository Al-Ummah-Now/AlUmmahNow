import Link from '@/components/AppLink';
import { PageTabs } from '@/components/PageTabs';
import { PriorityTabs } from '@/components/PriorityTabs';
import { FilterForm } from '@/components/content/FilterForm';
import { MetaLine } from '@/components/content/parts';
import { CellTime, CellValue } from '@/components/list/Cell';
import { col } from '@/components/list/columns';
import { TablePager } from '@/components/list/TablePager';
import { stackTable } from '@/components/stack-table';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import { KidsStateChip, KidsTranscriptJob } from '@/components/kids-check/parts';
import { kidsWaitKey } from '@/components/kids-check/wait-key';
import { ErrorAlert, cardClass, linkClass } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { formatNumber } from '@/i18n/translate';
import { captionJobHref } from '@/lib/jobs/caption-job-href';
import { listKidsChecks } from '@/lib/api/kids-check';
import type { KidsCheckListResult, KidsCheckListView, KidsCheckRowView } from '@/lib/api/kids-check-types';
import { requireTab } from '@/lib/area-access';
import { categoryLabel } from '@/lib/category-label';
import { shownViews } from '@/lib/list/shown-views';
import { tablePageSize } from '@/lib/list/page-size-server';
import { logger } from '@/lib/logger';
import { adminVideoTitle } from '@/lib/video-title';
import { kidsReasonText } from '@al-ummah/shared-types';

export const dynamic = 'force-dynamic';

const VIEWS: KidsCheckListView[] = ['decide', 'waiting', 'failed', 'not_suitable', 'suitable', 'all'];
const PATH = '/moderation/review/kids';
const thClass = 'text-start px-4 py-3 text-fg-muted font-medium whitespace-nowrap';
/** Reasons named in the list; the rest are on the video's page */
const SHOWN_REASONS = 2;

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Videos in review › Kids check (owner 2026-12-23): every video for kids and whether it suits young children. A video
 * is left out of the kids categories until it is found suitable, by the check or by a person here.
 */
export default async function KidsCheckPage({ searchParams }: PageProps) {
  const access = await requireTab('/moderation/review', 'kids');
  if (!access) return null;
  const raw = await searchParams;
  const { t, locale } = await getI18n();
  const view: KidsCheckListView = VIEWS.includes(raw.view as KidsCheckListView) ? (raw.view as KidsCheckListView) : 'decide';
  const category = typeof raw.category === 'string' && /^[a-z][a-z0-9_]{1,39}$/.test(raw.category) ? raw.category : undefined;
  const page = Math.max(1, Math.floor(Number(raw.page)) || 1);
  const pageSize = await tablePageSize('kids-check', raw);
  const n = (value: number) => formatNumber(value, locale);

  let list: KidsCheckListResult | null = null;
  try {
    list = await listKidsChecks({ view, category, limit: pageSize, offset: (page - 1) * pageSize });
  } catch (e) {
    logger.error('[kids-check] Failed to load the list', { view, error: e instanceof Error ? e.message : String(e) });
  }
  const categories = list?.categories ?? [];
  const jobHref = list?.items.some((row) => row.transcriptJob) ? await captionJobHref(access) : null;

  const why = (row: KidsCheckRowView) => {
    const job = row.transcriptJob && jobHref && <KidsTranscriptJob href={jobHref(row.transcriptJob)} className="text-xs" />;
    if (row.state === 'waiting') return <div className="min-w-0 space-y-1"><p><CellValue value={t(`kidsCheck.wait.${kidsWaitKey(row.waitReason, row.transcriptJob)}`)} /></p>{job && <p>{job}</p>}</div>;
    if (!row.reasons.length) return <CellValue value={row.state === 'failed' ? t('kidsCheck.failedShort') : null} />;
    const first = row.reasons.find((r) => r.quote);
    return (
      <div className="min-w-0 space-y-1">
        <ul className="space-y-0.5">
          {row.reasons.slice(0, SHOWN_REASONS).map((r) => <li key={r.code} data-testid="kids-row-reason" data-code={r.code}>{kidsReasonText(r.code)[locale]}</li>)}
        </ul>
        {row.reasons.length > SHOWN_REASONS && <p className="text-xs text-fg-muted">{t('kidsCheck.moreReasons', { count: row.reasons.length - SHOWN_REASONS })}</p>}
        {first?.quote && <p className="line-clamp-2 break-words text-xs text-fg-muted" data-testid="kids-row-quote"><bdi>{first.quote}</bdi></p>}
        {job && <p>{job}</p>}
      </div>
    );
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-fg">{t('kidsCheck.title')}</h1>
          <p className="mt-1 max-w-prose text-fg-muted">{t('kidsCheck.subtitle')}</p>
        </div>
        <Link href={`${PATH}/settings`} className={linkClass}>{t('kidsCheck.settingsLink')}</Link>
      </div>
      <PageTabs area="/moderation/review" label="subPages.review.label" testId="review-area-tabs" />

      {!list && <ErrorAlert testId="kids-check-error">{t('kidsCheck.loadError')}</ErrorAlert>}
      {list && (
        <>
          <div className="flex flex-wrap items-end justify-between gap-4">
            <PriorityTabs
              label={t('kidsCheck.viewsLabel')}
              testId="kids-views"
              className="w-full border-b border-border"
              rowClassName="gap-1"
              tabClassName="inline-flex min-h-11 items-center gap-2 whitespace-nowrap px-3 py-2 -mb-px border-b-2 text-sm font-medium rounded-t focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
              currentClassName="border-accent text-fg"
              idleClassName="border-transparent text-fg-muted hover:text-fg hover:border-border"
              tabTestIdPrefix="kids-view-"
              tabs={shownViews(VIEWS.map((id) => ({ id, count: list.counts[id] })), (v) => v.id === view).map((v) => ({
                id: v.id,
                label: t(`kidsCheck.view.${v.id}`),
                href: `${PATH}?${new URLSearchParams({ view: v.id, ...(category ? { category } : {}) })}`,
                current: v.id === view,
                extra: <span className="rounded bg-surface-2 px-1.5 py-0.5 text-xs" data-pill="plain" data-help-exempt="the tab's count, named by the tab" data-testid={`kids-view-count-${v.id}`}>{n(v.count)}</span>,
                extraKey: String(v.count),
              }))}
            />
            <p className="max-w-prose text-sm text-fg-muted">{t(`kidsCheck.viewHint.${view}`)}</p>
            <FilterForm
              action={PATH}
              label={t('kidsCheck.filterLabel')}
              testId="kids-filters"
              className=""
              hidden={{ view }}
              values={{ view, category: category ?? '' }}
              fields={[{ kind: 'select', name: 'category', label: t('kidsCheck.category'), allLabel: t('kidsCheck.anyCategory'), options: categories.filter((c) => c.kids || c.value === category).map((c) => ({ value: c.value, label: c.label[locale] || c.label.en })) }]}
            />
          </div>

          <HelpCard help="moderation.kids-list" className={`relative ${cardClass} p-0`}>
            {list.items.length === 0 ? (
              <p className="p-6 text-fg-muted" data-testid="kids-empty">{t(view === 'decide' ? 'kidsCheck.emptyDecide' : 'kidsCheck.empty')}</p>
            ) : (
              <table {...stackTable.table} className={`${stackTable.className} aun-fit w-full text-sm`} data-testid="kids-table">
                <thead {...stackTable.rowgroup}>
                  <tr {...stackTable.row} className="border-b border-border">
                    <th {...stackTable.columnheader} scope="col" className={thClass}>{t('kidsCheck.columns.video')}</th>
                    <th {...stackTable.columnheader} scope="col" className={`${thClass} md:w-52`}>{t('kidsCheck.columns.state')}</th>
                    <th {...stackTable.columnheader} scope="col" className={thClass}>{t('kidsCheck.columns.why')}</th>
                    <th {...stackTable.columnheader} scope="col" className={`${thClass} ${col.date}`}>{t('kidsCheck.columns.when')}</th>
                    <th {...stackTable.columnheader} scope="col" className={`${thClass} md:w-28`}><span className="sr-only">{t('kidsCheck.columns.action')}</span></th>
                  </tr>
                </thead>
                <tbody {...stackTable.rowgroup}>
                  {list.items.map((row) => {
                    const title = adminVideoTitle({ id: row.videoId, title: row.title, titleLocalized: row.titleLocalized }, locale);
                    const href = `${PATH}/${encodeURIComponent(row.videoId)}`;
                    return (
                      <tr key={row.videoId} {...stackTable.row} className="border-b border-border align-top last:border-0" data-testid="kids-row" data-video-id={row.videoId} data-state={row.state}>
                        <td role="cell" className="px-4 py-3">
                          <div className="flex items-start gap-3">
                            {row.thumbnailUrl ? (
                              // eslint-disable-next-line @next/next/no-img-element -- a creator's picture from another host, as in the other lists
                              <img src={row.thumbnailUrl} alt="" className="aspect-video w-24 shrink-0 rounded bg-surface-2 object-cover" loading="lazy" />
                            ) : (
                              <div className="aspect-video w-24 shrink-0 rounded bg-surface-2" aria-hidden="true" />
                            )}
                            <div className="min-w-0">
                              <CellValue value={title ?? row.videoId} kind={title ? 'text' : 'id'} href={href} testId="kids-row-title" />
                              <MetaLine className="text-xs text-fg-muted" locale={locale} parts={[row.channelName, row.category && categoryLabel(row.category, locale, categories)]} />
                              {title && <CellValue value={row.videoId} kind="id" className="text-xs text-fg-muted" testId="kids-row-id" />}
                            </div>
                          </div>
                        </td>
                        <td {...stackTable.cell(t('kidsCheck.columns.state'))} className="px-4 py-3">
                          <div className="flex flex-col items-start gap-1">
                            <KidsStateChip state={row.state} waitReason={row.waitReason} />
                            {row.held && <Tip help="moderation.kids-restricted" className="rounded bg-danger-bg px-1 text-xs text-danger-fg" data-testid="kids-restricted">{t('kidsCheck.restricted')}</Tip>}
                            {row.askedAt !== null && row.needsDecision && <span className="text-xs text-fg-muted" data-testid="kids-row-asked">{t('kidsCheck.asked')}</span>}
                            {row.decidedBy === 'person' && <CellValue className="text-xs text-fg-muted" value={row.decidedName ? t('kidsCheck.decidedBy', { name: row.decidedName }) : t('kidsCheck.decidedByPerson')} />}
                          </div>
                        </td>
                        <td {...stackTable.cell(t('kidsCheck.columns.why'))} className="px-4 py-3 text-fg">{why(row)}</td>
                        <td {...stackTable.cell(t('kidsCheck.columns.when'))} className="whitespace-nowrap px-4 py-3 text-fg-muted"><CellTime value={row.updatedAt} /></td>
                        <td {...stackTable.cell('')} className="px-4 py-3">
                          <Link href={href} className={linkClass} aria-label={t(row.needsDecision ? 'kidsCheck.decideNamed' : 'kidsCheck.openNamed', { title: title ?? row.videoId })} data-testid="kids-row-open">{t(row.needsDecision ? 'kidsCheck.decide' : 'kidsCheck.open')}</Link>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </HelpCard>
          <TablePager table="kids-check" position={{ kind: 'page', page, total: list.total }} pageSize={pageSize} shown={list.items.length} testId="kids-pager" />
        </>
      )}
    </div>
  );
}
