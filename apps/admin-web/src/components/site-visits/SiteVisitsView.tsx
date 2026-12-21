'use client';

/**
 * The Site visits panel (D-SEO-9): visits to the videos site in the chosen
 * period, per day, by source, by landing page kind and by referring website,
 * from admin-api GET /api/content/analytics/visits (cookieless daily
 * counters; aggregates only, nothing per visitor). Loads through TanStack
 * Query so a period switch keeps the last numbers on screen until the new
 * ones arrive; a failure shows the shared FriendlyError, reported once.
 */
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey, Translator } from '@/i18n/translate';
import { TimeSeriesChart } from '@/components/charts/TimeSeriesChart';
import { ListError } from '@/components/list/ListStates';
import { cardClass } from '@/components/ui';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import type { HelpId } from '@/lib/help/ids';
import { stackTable } from '@/components/stack-table';
import { contentApi } from '@/lib/list/api-client';
import {
  OTHER_ORIGIN,
  countryName,
  dailyPoints,
  topCountries,
  groupSources,
  shareOf,
  sourceName,
  visitFormats,
  visitPeriodLabel,
  type SiteVisitsReport,
  type VisitFormats,
  type VisitPeriod,
} from '@/lib/site-visits';
import { CellValue } from '@/components/list/Cell';

export const siteVisitsKey = (days: number) => ['admin-site-visits', days] as const;
const STALE_MS = 60_000;

/** A row's share of the period's visits as a bar; its tooltip gives the share as a number. */
function Bar({ share, label }: { share: number; label: string }) {
  return (
    <Tip help="site-visits.share" icon detail={label} className="block h-2 w-full overflow-hidden rounded bg-border">
      <span className="block h-full rounded bg-chart-1" style={{ width: `${(share * 100).toFixed(1)}%` }} />
    </Tip>
  );
}

interface Row {
  key: string;
  label: string;
  visits: number;
  /** Indented under the row above (an engine inside "Search engines") */
  nested?: boolean;
  /** A left-to-right token (utm value, host): isolated so it keeps its order in Arabic */
  ltr?: boolean;
  testId?: string;
}

/** A breakdown as a table: name, a bar of its share of the period's visits, the count and the share. */
function Breakdown({ id, title, help, rows, total, empty, t, f, testId }: { id: string; title: string; help: HelpId; rows: Row[]; total: number; empty: string; t: Translator; f: VisitFormats; testId: string }) {
  return (
    <HelpCard help={help} className={`relative ${cardClass}`} aria-labelledby={id} data-testid={testId}>
      <h2 id={id} className="mb-3 text-lg font-semibold text-fg">{title}</h2>
      {rows.length === 0 ? (
        <p className="text-fg-muted" data-testid={`${testId}-empty`}>{empty}</p>
      ) : (
        <table {...stackTable.table} className={`w-full text-sm ${stackTable.className}`}>
          <caption className="sr-only">{title}</caption>
          <thead {...stackTable.rowgroup}>
            <tr {...stackTable.row} className="text-fg-muted">
              <th {...stackTable.columnheader} scope="col" className="p-1 text-start font-medium">{t('siteVisits.table.name')}</th>
              <th {...stackTable.columnheader} scope="col" className="w-1/3 p-1"><span className="sr-only">{t('siteVisits.table.share')}</span></th>
              <th {...stackTable.columnheader} scope="col" className="p-1 text-end font-medium">{t('siteVisits.table.visits')}</th>
              <th {...stackTable.columnheader} scope="col" className="p-1 text-end font-medium">{t('siteVisits.table.share')}</th>
            </tr>
          </thead>
          <tbody {...stackTable.rowgroup}>
            {rows.map((r) => {
              const share = shareOf(r.visits, total);
              return (
                <tr {...stackTable.row} key={r.key} className={r.nested ? '' : 'border-t border-border'} data-testid={r.testId} data-visits={r.visits}>
                  <th {...stackTable.rowheader} scope="row" className={`p-1 text-start break-words ${r.nested ? 'ps-5 font-normal text-fg-muted' : 'font-medium text-fg'}`}>{r.ltr ? <bdi dir="ltr">{r.label}</bdi> : r.label}</th>
                  <td {...stackTable.cell(t('siteVisits.table.share'))} className="p-1 align-middle"><Bar share={share} label={f.percent(share)} /></td>
                  <td {...stackTable.cell(t('siteVisits.table.visits'))} className="p-1 text-end tabular-nums text-fg"><CellValue value={f.count(r.visits)} /></td>
                  <td {...stackTable.cell(t('siteVisits.table.share'))} className="p-1 text-end tabular-nums text-fg-muted"><CellValue value={f.percent(share)} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </HelpCard>
  );
}

function Tile({ label, value, sub, help, testId }: { label: string; value: string; sub?: string; help: HelpId; testId: string }) {
  return (
    <HelpCard as="div" help={help} className="rounded border border-border bg-surface-2 p-4">
      <dl>
        <dt className="text-sm text-fg-muted">{label}</dt>
        <dd className="mt-1 text-2xl font-semibold text-fg tabular-nums" data-testid={testId}>{value}</dd>
        {sub && <dd className="mt-1 text-xs text-fg-muted">{sub}</dd>}
      </dl>
    </HelpCard>
  );
}

function Skeleton({ label }: { label: string }) {
  return (
    <div className="space-y-6" role="status" aria-label={label} data-testid="site-visits-loading">
      {[0, 1, 2].map((i) => (
        <div key={i} className={`${cardClass} space-y-3`} aria-hidden="true" data-help-exempt="a loading placeholder">
          <span className="block h-5 w-1/3 rounded bg-surface-2 animate-pulse" />
          <span className="block h-24 w-full rounded bg-surface-2 animate-pulse" />
        </div>
      ))}
    </div>
  );
}

export function SiteVisitsPanel({ report, t, locale }: { report: SiteVisitsReport; t: Translator; locale: string }) {
  const f = visitFormats(locale);
  const points = dailyPoints(report);
  const total = report.visits;
  const automated = report.automated ?? 0;
  const average = points.length > 0 ? total / points.length : 0;
  const busiest = points.reduce<{ t: string; value: number } | null>((best, p) => (p.value > 0 && (!best || p.value > best.value) ? p : best), null);
  const periodLabel = visitPeriodLabel(t, report.days);
  const range = t('siteVisits.range', { from: f.date(report.from), to: f.date(report.to) });

  const groupLabel = (g: string) => t(`siteVisits.sources.${g}` as MessageKey);
  const sourceRows: Row[] = groupSources(report.sources).flatMap((g) => [
    { key: g.group, label: groupLabel(g.group), visits: g.visits, testId: `site-visits-source-${g.group}` },
    ...g.items.map((i) => ({ key: `${g.group}:${i.name}`, label: sourceName(i.name) ?? t('siteVisits.sources.ai'), visits: i.visits, nested: true, testId: `site-visits-source-${g.group}-${i.name}` })),
  ]);
  const landingRows: Row[] = report.landing
    .filter((l) => l.visits > 0)
    .map((l) => {
      const key = `siteVisits.landing.${l.kind}` as MessageKey;
      const label = t(key);
      return { key: l.kind, label: label === key ? l.kind : label, visits: l.visits, testId: `site-visits-landing-${l.kind}` };
    });
  const referrerRows: Row[] = report.referrers.filter((r) => r.visits > 0).map((r) => ({ key: r.host, label: r.host, visits: r.visits, ltr: true, testId: 'site-visits-referrer' }));
  // Request origin: app or site, device, country, campaign (counted since collection began)
  const label = (prefix: string, value: string) => {
    const key = `siteVisits.${prefix}.${value}` as MessageKey;
    const text = t(key);
    return text === key ? value : text;
  };
  const surfaceRows: Row[] = (report.surfaces ?? []).filter((r) => r.visits > 0).map((r) => ({ key: r.surface, label: label('surfaces', r.surface), visits: r.visits, testId: `site-visits-surface-${r.surface}` }));
  const deviceRows: Row[] = (report.devices ?? []).filter((r) => r.visits > 0).map((r) => ({ key: r.device, label: label('devices', r.device), visits: r.visits, testId: `site-visits-device-${r.device}` }));
  const countryRows: Row[] = topCountries(report.countries ?? []).map((r) => ({
    key: r.country,
    label: r.country === OTHER_ORIGIN ? t('siteVisits.otherCountries') : countryName(r.country, locale),
    visits: r.visits,
    testId: `site-visits-country-${r.country}`,
  }));
  const campaignRows: Row[] = (report.campaigns ?? []).filter((r) => r.visits > 0).map((r) => ({
    key: r.campaign,
    label: r.campaign === OTHER_ORIGIN ? t('siteVisits.otherCampaigns') : r.campaign,
    visits: r.visits,
    ltr: r.campaign !== OTHER_ORIGIN,
    testId: 'site-visits-campaign',
  }));
  const hasOrigin = surfaceRows.length + deviceRows.length + countryRows.length > 0;

  return (
    <div className="space-y-6" data-testid="site-visits-panel" data-days={report.days}>
      <div className={`grid grid-cols-1 gap-3 ${automated > 0 ? 'sm:grid-cols-2 lg:grid-cols-4' : 'sm:grid-cols-3'}`} data-testid="site-visits-tiles">
        <Tile label={t('siteVisits.tiles.visits')} value={f.stat(total)} sub={range} help="site-visits.total" testId="site-visits-total" />
        <Tile label={t('siteVisits.tiles.average')} value={f.stat(Math.round(average))} sub={periodLabel} help="site-visits.average" testId="site-visits-average" />
        <Tile
          help="site-visits.busiest"
          label={t('siteVisits.tiles.busiest')}
          value={busiest ? f.stat(busiest.value) : t('siteVisits.none')}
          sub={busiest ? f.date(busiest.t) : periodLabel}
          testId="site-visits-busiest"
        />
        {automated > 0 && (
          <Tile
            label={t('siteVisits.tiles.automated')}
            value={f.stat(automated)}
            sub={t('siteVisits.tiles.automatedSub')}
            help="site-visits.automated"
            testId="site-visits-automated"
          />
        )}
      </div>

      {total === 0 && (
        <div className={`${cardClass} text-center`} data-testid="site-visits-empty" data-help-exempt="the empty state above the chart, which has its own help">
          <p className="font-medium text-fg">{t('siteVisits.empty.title')}</p>
          <p className="mt-1 text-sm text-fg-muted">{t('siteVisits.empty.body')}</p>
        </div>
      )}

      <HelpCard as="div" help="site-visits.chart" className={cardClass}>
        <TimeSeriesChart
          help="site-visits.chart"
          title={t('siteVisits.chart.title', { period: periodLabel })}
          points={total === 0 ? points.map((p) => ({ t: p.t, value: null })) : points}
          locale={locale}
          format={f.axis}
          timeLabel={f.day}
          integer
          labels={{
            chart: t('siteVisits.chart.title', { period: periodLabel }),
            table: t('siteVisits.chart.table'),
            time: t('siteVisits.chart.day'),
            value: t('siteVisits.table.visits'),
            empty: t('siteVisits.chart.empty'),
            noValue: '—',
          }}
          testId="site-visits-chart"
        />
      </HelpCard>

      {total > 0 && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <Breakdown id="site-visits-sources-title" title={t('siteVisits.sourcesTitle')} help="site-visits.sources" rows={sourceRows} total={total} empty={t('siteVisits.chart.empty')} t={t} f={f} testId="site-visits-sources" />
          <Breakdown id="site-visits-landing-title" title={t('siteVisits.landingTitle')} help="site-visits.landing" rows={landingRows} total={total} empty={t('siteVisits.chart.empty')} t={t} f={f} testId="site-visits-landing" />
          <div className="lg:col-span-2">
            <Breakdown id="site-visits-referrers-title" title={t('siteVisits.referrersTitle')} help="site-visits.referrers" rows={referrerRows} total={total} empty={t('siteVisits.referrersEmpty')} t={t} f={f} testId="site-visits-referrers" />
          </div>
          {hasOrigin && (
            <>
              <p className="text-sm text-fg-muted lg:col-span-2" data-testid="site-visits-origin-note">{t('siteVisits.originNote')}</p>
              <Breakdown id="site-visits-surfaces-title" title={t('siteVisits.surfacesTitle')} help="site-visits.surfaces" rows={surfaceRows} total={total} empty={t('siteVisits.chart.empty')} t={t} f={f} testId="site-visits-surfaces" />
              <Breakdown id="site-visits-devices-title" title={t('siteVisits.devicesTitle')} help="site-visits.devices" rows={deviceRows} total={total} empty={t('siteVisits.chart.empty')} t={t} f={f} testId="site-visits-devices" />
              <Breakdown id="site-visits-countries-title" title={t('siteVisits.countriesTitle')} help="site-visits.countries" rows={countryRows} total={total} empty={t('siteVisits.chart.empty')} t={t} f={f} testId="site-visits-countries" />
              <Breakdown id="site-visits-campaigns-title" title={t('siteVisits.campaignsTitle')} help="site-visits.campaigns" rows={campaignRows} total={total} empty={t('siteVisits.campaignsEmpty')} t={t} f={f} testId="site-visits-campaigns" />
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function SiteVisitsView({ days }: { days: VisitPeriod }) {
  const { t, locale } = useLanguage();
  const query = useQuery({
    queryKey: siteVisitsKey(days),
    queryFn: ({ signal }) => contentApi.get<SiteVisitsReport>('analytics/visits', { days }, signal),
    placeholderData: keepPreviousData,
    staleTime: STALE_MS,
  });

  if (query.isError && !query.data) return <ListError error={query.error} onRetry={() => void query.refetch()} testId="site-visits-error" />;
  if (!query.data) return <Skeleton label={t('siteVisits.loading')} />;
  return (
    <div aria-busy={query.isFetching ? 'true' : 'false'} className={query.isPlaceholderData ? 'opacity-60' : undefined}>
      <SiteVisitsPanel report={query.data} t={t} locale={locale} />
    </div>
  );
}
