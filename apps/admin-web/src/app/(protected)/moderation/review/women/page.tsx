import Link from '@/components/AppLink';
import { PageTabs } from '@/components/PageTabs';
import { PriorityTabs } from '@/components/PriorityTabs';
import { OpenFile, TryAgain } from '@/components/blur-women/RowActions';
import { blurName, saidLines } from '@/components/blur-women/text';
import { MetaLine, Notice, StatGrid } from '@/components/content/parts';
import { HelpCard } from '@/components/help/HelpCard';
import { CellTime, CellValue } from '@/components/list/Cell';
import { TablePager } from '@/components/list/TablePager';
import { stackTable } from '@/components/stack-table';
import { ErrorAlert, cardClass, linkClass } from '@/components/ui';
import { PageTexts } from '@/i18n/PageTexts';
import { getI18n } from '@/i18n/server';
import { formatMonthName, formatNumber, formatStat } from '@/i18n/translate';
import { getBlurOverview, listBlurCases, listBlurFiles } from '@/lib/api/blur-women';
import type { BlurOverview, BlurView } from '@/lib/api/blur-women-types';
import { requireTab } from '@/lib/area-access';
import { shownViews } from '@/lib/list/shown-views';
import { tablePageSize } from '@/lib/list/page-size-server';
import { logger } from '@/lib/logger';
import { formatFixed, formatMoney } from '@al-ummah/shared-types';

export const dynamic = 'force-dynamic';

const VIEWS: BlurView[] = ['open', 'failed', 'waiting', 'blurred', 'decided'];
const PATH = '/moderation/review/women';
const thClass = 'text-start px-4 py-3 text-fg-muted font-medium whitespace-nowrap';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** Videos in review › Women blurred (Lawh `blur-women-corrections`): what people say is wrong first, then what the check gave up, has not reached, and blurred. */
export default async function WomenBlurredPage({ searchParams }: PageProps) {
  if (!(await requireTab('/moderation/review', 'women'))) return null;
  const raw = await searchParams;
  const { t, locale } = await getI18n();
  const view: BlurView = VIEWS.includes(raw.view as BlurView) ? (raw.view as BlurView) : 'open';
  const limit = await tablePageSize('blur-women', raw);
  const ofCases = view === 'open' || view === 'decided';
  const cursor = typeof raw.cursor === 'string' && (ofCases ? /^-?\d{1,16}~[\w-]{1,64}$/ : /^\d{1,6}~\d{1,16}~[\w-]{1,80}$/).test(raw.cursor) ? raw.cursor : undefined;

  let overview: BlurOverview | null = null;
  let failed = false;
  let cases: Awaited<ReturnType<typeof listBlurCases>> | null = null;
  let files: Awaited<ReturnType<typeof listBlurFiles>> | null = null;
  try {
    overview = await getBlurOverview();
    if (overview) {
      if (ofCases) cases = await listBlurCases({ status: view, cursor, limit });
      else files = await listBlurFiles({ list: view, cursor, limit });
    }
  } catch (e) {
    failed = true;
    logger.error('[blur-women] Failed to load the list', { view, error: e instanceof Error ? e.message : String(e) });
  }

  const list = cases ?? files;
  const middle = view === 'open' ? 'says' : view === 'decided' ? 'decision' : view === 'blurred' ? null : 'why';
  const time = view === 'open' || view === 'waiting' ? 'since' : 'when';
  const budget = overview?.budget;
  const rows = [
    ...(cases?.items ?? []).map((row) => ({
      row, id: row.id, at: view === 'open' ? row.waitingSince : row.decidedAt, reason: null,
      text: view === 'open' ? saidLines(row, t, locale) : [row.decision && t(`blurWomen.decision.${row.decision}`), (row.applied === 'waits' || row.applied === 'failed') && t(`blurWomen.result.${row.applied}`)].filter((line): line is string => !!line),
    })),
    ...(files?.items ?? []).map((row) => ({ row, id: null, at: row.at, reason: row.reason, text: row.reason ? [t(`blurWomen.reason.${row.reason}`)] : view === 'waiting' ? [t('blurWomen.reason.inLine')] : [] })),
  ];

  return (
    <PageTexts of="blurWomen">
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-fg">{t('blurWomen.title')}</h1>
          <p className="mt-1 max-w-prose text-fg-muted">{t('blurWomen.subtitle')}</p>
        </div>
        <PageTabs area="/moderation/review" label="subPages.review.label" testId="review-area-tabs" />

        {failed && <ErrorAlert testId="women-error">{t('blurWomen.loadError')}</ErrorAlert>}
        {!failed && !overview && <Notice testId="women-off">{t('blurWomen.off')}</Notice>}
        {overview && (
          <>
            <HelpCard help="moderation.women-month" className={`${cardClass} space-y-4`} data-testid="women-month">
              <h2 className="font-semibold text-fg">{t('blurWomen.month.title')}</h2>
              <StatGrid stats={[
                { label: t('blurWomen.month.waiting'), value: formatStat(overview.counts.waiting, locale), testId: 'women-waiting' },
                { label: t('blurWomen.month.checked'), value: formatStat(overview.checked, locale), testId: 'women-checked' },
                { label: t('blurWomen.month.blurred'), value: formatStat(overview.counts.blurred, locale), testId: 'women-blurred' },
              ]} />
              <p className="text-sm text-fg">{t('blurWomen.month.hours', { hours: overview.hoursThisMonth })}</p>
              {budget && budget.limit !== null && (
                <div className="space-y-2" data-testid="women-money">
                  <p className="text-sm text-fg">
                    {t('blurWomen.month.money', {
                      spent: locale === 'ar' ? formatFixed(locale, budget.spent, 2) : formatMoney(locale, budget.spent),
                      limit: locale === 'ar' ? budget.limit : formatMoney(locale, budget.limit, 'USD', { minimumFractionDigits: 0 }),
                      month: formatMonthName(budget.month, locale),
                    })}
                  </p>
                  <div aria-hidden="true" className="h-3 overflow-hidden rounded border border-border bg-surface-2"><div data-help-exempt="the line above says the same in words" className="h-full bg-accent" style={{ width: `${Math.min(100, (budget.spent / (budget.limit || 1)) * 100)}%` }} /></div>
                </div>
              )}
              {budget?.reachedAt && <Notice tone="warn" testId="women-stopped">{t('blurWomen.month.stopped', { day: formatMonthName(budget.month, locale, true) })}</Notice>}
            </HelpCard>

            <PriorityTabs
              label={t('blurWomen.viewsLabel')}
              testId="women-views"
              className="w-full border-b border-border"
              rowClassName="gap-1"
              tabClassName="inline-flex min-h-11 items-center gap-2 whitespace-nowrap px-3 py-2 -mb-px border-b-2 text-sm font-medium rounded-t focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
              currentClassName="border-accent text-fg"
              idleClassName="border-transparent text-fg-muted hover:text-fg hover:border-border"
              tabTestIdPrefix="women-view-"
              tabs={shownViews(VIEWS.map((id) => ({ id, count: overview.counts[id] })), (v) => v.id === view).map((v) => ({
                id: v.id,
                label: t(`blurWomen.view.${v.id}`),
                href: v.id === 'open' ? PATH : `${PATH}?view=${v.id}`,
                current: v.id === view,
                extra: <span className="rounded bg-surface-2 px-1.5 py-0.5 text-xs" data-pill="plain" data-help-exempt="the tab's count, named by the tab" data-testid={`women-count-${v.id}`}>{formatNumber(v.count, locale)}</span>,
                extraKey: String(v.count),
              }))}
            />
            {view === 'failed' && rows.some(({ row }) => row.kind === 'video') && <p className="max-w-prose text-sm text-fg-muted">{t('blurWomen.filesAsTheyAre')}</p>}

            {!failed && (
              <HelpCard help="moderation.women-list" className={`relative ${cardClass} p-0`}>
                {rows.length === 0 ? !list?.withheld && (
                  <p className="p-6 text-fg-muted" data-testid="women-empty">{t(view === 'open' ? 'blurWomen.emptyOpen' : 'blurWomen.empty')}</p>
                ) : (
                  // On a phone only the first row keeps clear of the card's "!", so that the lines between the rows reach both edges
                  <table {...stackTable.table} className={`${stackTable.className} aun-fit w-full text-sm max-md:!pe-0`} data-testid="women-table">
                    <thead {...stackTable.rowgroup}>
                      <tr {...stackTable.row} className="border-b border-border">
                        <th {...stackTable.columnheader} scope="col" className={thClass}>{t('blurWomen.columns.file')}</th>
                        {middle && <th {...stackTable.columnheader} scope="col" className={thClass}>{t(`blurWomen.columns.${middle}`)}</th>}
                        <th {...stackTable.columnheader} scope="col" className={`${thClass} md:w-40`}>{t(`blurWomen.columns.${time}`)}</th>
                        {view === 'failed' && <th {...stackTable.columnheader} scope="col" className={`${thClass} md:w-56`}><span className="sr-only">{t('blurWomen.columns.action')}</span></th>}
                      </tr>
                    </thead>
                    <tbody {...stackTable.rowgroup}>
                      {rows.map(({ row, id, at, text }) => {
                        const { name, parts } = blurName(row, t, locale);
                        return (
                          <tr key={`${row.kind}:${row.subject}`} {...stackTable.row} className="border-b border-border align-top last:border-0 max-md:first:pe-[30px]" data-testid="women-row" data-kind={row.kind} data-subject={row.subject}>
                            <td role="cell" className="px-4 py-3">
                              <div className="flex items-start gap-3">
                                {row.image ? (
                                  // eslint-disable-next-line @next/next/no-img-element -- what everybody sees, from the media host, as in the other lists
                                  <img src={row.image} alt="" className="aspect-video w-24 shrink-0 rounded bg-surface-2 object-cover" loading="lazy" />
                                ) : (
                                  <div className="aspect-video w-24 shrink-0 rounded bg-surface-2" aria-hidden="true" />
                                )}
                                <div className="min-w-0">
                                  {id ? <Link href={`${PATH}/${encodeURIComponent(id)}`} className={`${linkClass} own-dir break-words underline`} data-testid="women-open"><bdi>{name}</bdi></Link> : <OpenFile kind={row.kind} subject={row.subject} name={name} />}
                                  <MetaLine className="text-xs text-fg-muted" locale={locale} parts={parts} />
                                </div>
                              </div>
                            </td>
                            {middle && (
                              <td {...stackTable.cell(t(`blurWomen.columns.${middle}`))} className="px-4 py-3 text-fg" data-testid="women-text">
                                {text.length ? text.map((line) => <p key={line}>{line}</p>) : <CellValue value={null} />}
                              </td>
                            )}
                            <td {...stackTable.cell(t(`blurWomen.columns.${time}`))} className="whitespace-nowrap px-4 py-3 text-fg-muted"><CellTime value={at} /></td>
                            {view === 'failed' && <td {...stackTable.cell('')} className="px-4 py-3"><TryAgain kind={row.kind} subject={row.subject} name={name} /></td>}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
                {list?.withheld && <p className={`text-sm text-fg-muted ${rows.length ? 'border-t border-border px-4 py-3' : 'p-6'}`} data-testid="women-withheld">{t('blurWomen.withheld')}</p>}
              </HelpCard>
            )}
            {list && <TablePager table="blur-women" position={{ kind: 'cursor', cursor: cursor ?? null, nextCursor: list.cursor }} pageSize={limit} shown={list.items.length} testId="women-pager" />}
          </>
        )}
      </div>
    </PageTexts>
  );
}
