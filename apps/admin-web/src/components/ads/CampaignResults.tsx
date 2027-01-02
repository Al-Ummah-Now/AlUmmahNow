import { AD_LANGUAGE_LABELS, AD_SURFACE_LABELS, numberFormat, type AdCounts, type AdResults } from '@al-ummah/shared-types';
import { TimeSeriesChart } from '@/components/charts/TimeSeriesChart';
import { Notice } from '@/components/content/parts';
import { HelpCard } from '@/components/help/HelpCard';
import { cardClass } from '@/components/ui';
import type { Locale } from '@/i18n/config';
import type { Translator } from '@/i18n/translate';
import { MissingDays, UnusualDays } from './UnusualDays';
import { adDayText, everyDay, hasNumbers, openedShare } from '@/lib/ads/results';

const NONE = '—';

/** A campaign's numbers: four totals, shown per day, and by place and site language. */
export function CampaignResults({ results: r, t, locale }: { results: AdResults; t: Translator; locale: Locale }) {
  const n = numberFormat(locale);
  const count = (value: number | null) => (value === null ? t('ads.report.notMeasured') : n.format(value));
  const known = hasNumbers(r);
  const total = (value: number | null) => (known ? count(value) : NONE);
  const share = openedShare(r);
  const tiles: [string, string, string][] = [
    ['shown', t('ads.results.shown'), total(r.total.shown)],
    ['opened', t('ads.results.opened'), total(r.total.opened)],
    ['share', t('ads.results.share'), share === null ? NONE : numberFormat(locale, { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(share)],
    ['reports', t('ads.results.reports'), count(r.reports)],
  ];
  const days = everyDay(r.days);
  const marks = new Map(r.days.map((d) => [d.day, `${d.estimated ? '*' : ''}${d.soFar ? ` (${t('ads.report.soFar')})` : ''}`]));
  const split = (key: string, title: string, first: string, rows: [string, AdCounts][]) => (
    <HelpCard help="ads.results" className={`relative ${cardClass}`} data-testid={`ad-results-${key}`}>
      <h2 className="mb-3 text-lg font-semibold text-fg">{title}</h2>
      <table className="w-full text-sm">
        <caption className="sr-only">{title}</caption>
        <thead>
          <tr className="border-b border-border text-fg-muted">
            <th scope="col" className="py-2 text-start font-medium"><span className="sr-only">{first}</span></th>
            <th scope="col" className="py-2 text-end font-medium">{t('ads.results.shown')}</th>
            <th scope="col" className="py-2 text-end font-medium">{t('ads.results.opened')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, x]) => (
            <tr key={label} className="border-b border-border last:border-0">
              <th scope="row" className="py-2 text-start font-normal text-fg">{label}</th>
              <td className="py-2 text-end tabular-nums text-fg">{count(x.shown)}</td>
              <td className="py-2 text-end tabular-nums text-fg">{count(x.opened)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </HelpCard>
  );
  return (
    <>
      {r.today !== 'read' && (
        <Notice tone={r.today === 'unavailable' ? 'warn' : 'info'} testId="ad-results-today">
          {t(r.today === 'not_set_up' ? 'ads.results.notCounted' : r.days.length ? 'ads.results.todayUnavailable' : 'ads.results.unavailable')}
        </Notice>
      )}
      <MissingDays days={r.missing} t={t} locale={locale} />
      <UnusualDays days={r.unusual} t={t} locale={locale} />
      <dl className="mb-4 grid grid-cols-2 gap-4 lg:grid-cols-4">
        {tiles.map(([key, label, value]) => (
          <HelpCard key={key} as="div" dl help="ads.results" className={cardClass.replace('p-6', 'p-4')}>
            <dt className="text-sm text-fg-muted">{label}</dt>
            <dd className="mt-1 text-2xl font-bold tabular-nums text-fg" data-testid={`ad-results-${key}`}>{value}</dd>
          </HelpCard>
        ))}
      </dl>
      <HelpCard help="ads.results" className={`${cardClass} mb-4`}>
        <TimeSeriesChart
          help="ads.shown-per-day"
          title={t('ads.results.perDay')}
          points={days.map(({ day, result }) => ({ t: day, value: result?.shown ?? null }))}
          locale={locale}
          format={(value) => n.format(value)}
          timeLabel={(day) => `${adDayText(day, locale)}${marks.get(day) ?? ''}`}
          integer
          labels={{ chart: t('ads.results.perDay'), table: t('ads.results.asTable'), time: t('ads.results.day'), value: t('ads.results.shown'), empty: t(known ? 'ads.results.empty' : 'ads.results.noNumbers'), noValue: NONE }}
          testId="ad-results-chart"
        />
      </HelpCard>
      {r.days.length > 0 && (
        <div className="grid gap-4 lg:grid-cols-2">
          {split('places', t('ads.results.byPlace'), t('ads.results.place'), r.surfaces.map((x) => [AD_SURFACE_LABELS[x.key][locale], x]))}
          {split('languages', t('ads.results.byLanguage'), t('ads.results.language'), r.languages.map((x) => [AD_LANGUAGE_LABELS[x.key][locale], x]))}
        </div>
      )}
      <div className="mt-4 space-y-1 text-sm text-fg-muted">
        <p>{t('ads.results.whatCounts')}</p>
        <p>{t('ads.report.approximate')}</p>
        {r.days.some((d) => d.estimated) && <p data-testid="ad-results-estimated">* {t('ads.results.estimated')}</p>}
      </div>
    </>
  );
}
