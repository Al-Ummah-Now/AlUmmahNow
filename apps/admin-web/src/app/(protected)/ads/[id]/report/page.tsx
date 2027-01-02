import { AD_LANGUAGES, AD_LANGUAGE_LABELS, adDayOf } from '@al-ummah/shared-types';
import { brandName } from '@al-ummah/tenancy';
import { ReportActions } from '@/components/ads/ReportActions';
import { InReport, MissingDays, UnusualDays } from '@/components/ads/UnusualDays';
import { ReportSheet } from '@/components/ads/ReportSheet';
import Link from '@/components/AppLink';
import { BackLink } from '@/components/content/parts';
import { firstParam, type SearchParams } from '@/components/content/query';
import { HelpCard } from '@/components/help/HelpCard';
import { ErrorAlert, cardClass } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { createTranslator } from '@/i18n/translate';
import { adReport, reportCsv } from '@/lib/ads/results';
import { getAdCampaign, getAdResults } from '@/lib/api/ads';
import { requireTab } from '@/lib/area-access';
import { pageBrand } from '@/lib/brand';
import { loaded } from '../../load';

export const dynamic = 'force-dynamic';

/** The report an admin sends to the sponsor, in English or Arabic whatever the admin reads: to print, or as a file. */
export default async function AdReportPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  if (!(await requireTab('/ads', 'campaigns'))) return null;
  const { id } = await params;
  const { t, locale: own } = await getI18n();
  const asked = firstParam((await searchParams).lang);
  const locale = AD_LANGUAGES.find((l) => l === asked) ?? own;
  const [campaign, results] = await Promise.all([loaded('campaign', () => getAdCampaign(id)), loaded('results', () => getAdResults(id))]);
  const back = `/ads/${encodeURIComponent(id)}/results`;
  if (!campaign || !results) {
    return (
      <div>
        <BackLink href={back} label={t('ads.report.back')} testId="ads-back" />
        <ErrorAlert testId="ads-load-error">{t('ads.loadFailed')}</ErrorAlert>
      </div>
    );
  }
  const now = new Date();
  const of = { campaign, results, locale, t: createTranslator(locale), now };
  return (
    <div>
      <BackLink href={back} label={t('ads.report.back')} testId="ads-back" />
      <h1 className="mb-1 text-3xl font-bold text-fg">{t('ads.report.title')}</h1>
      <p className="mb-4 max-w-3xl text-fg-muted">{t('ads.report.intro')}</p>
      <MissingDays days={results.missing} t={t} locale={own} />
      <UnusualDays days={results.unusual} t={t} locale={own} />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-4">
        <nav aria-label={t('ads.report.language')} className="flex gap-1 border-b border-border">
          {AD_LANGUAGES.map((l) => (
            <Link
              key={l}
              href={`/ads/${encodeURIComponent(id)}/report?lang=${l}`}
              aria-current={l === locale ? 'page' : undefined}
              className={`-mb-px inline-flex min-h-11 items-center whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium ${l === locale ? 'border-accent text-fg' : 'border-transparent text-fg-muted hover:text-fg'}`}
              data-testid={`ad-report-${l}`}
            >
              {AD_LANGUAGE_LABELS[l][own]}
            </Link>
          ))}
        </nav>
        <div>
          <ReportActions csv={reportCsv(adReport({ ...of, file: true }))} fileName={`ad-report-${adDayOf(now.getTime())}-${locale}.csv`} />
          <InReport results={results} t={t} />
        </div>
      </div>
      <HelpCard help="ads.report" className={`${cardClass} print-sheet max-w-4xl`}>
        <ReportSheet report={adReport(of)} locale={locale} from={brandName(pageBrand(), locale)} />
      </HelpCard>
    </div>
  );
}
