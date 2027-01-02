import { StopCampaign } from '@/components/ads/CampaignActions';
import { CampaignResults } from '@/components/ads/CampaignResults';
import { InReport } from '@/components/ads/UnusualDays';
import Link from '@/components/AppLink';
import { BackLink, MetaLine, smallButtonClass } from '@/components/content/parts';
import { ErrorAlert } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { adDaysText, adSponsorName } from '@/lib/ads/model';
import { getAdCampaign, getAdResults, getAdsState } from '@/lib/api/ads';
import { requireTab } from '@/lib/area-access';
import { loaded } from '../../load';

export const dynamic = 'force-dynamic';

/** What a campaign's ads did: shown, opened, and the report for the sponsor. */
export default async function AdResultsPage({ params }: { params: Promise<{ id: string }> }) {
  if (!(await requireTab('/ads', 'campaigns'))) return null;
  const { id } = await params;
  const { t, locale } = await getI18n();
  const [data, results, state] = await Promise.all([loaded('campaign', async () => ({ campaign: await getAdCampaign(id) })), loaded('results', () => getAdResults(id)), loaded('state', getAdsState)]);
  const c = data?.campaign;
  if (!c || !results) {
    return (
      <div>
        <BackLink href="/ads" label={t('ads.campaign.all')} testId="ads-back" />
        <ErrorAlert testId="ads-load-error">{t(data && !c ? 'ads.errors.not_found' : 'ads.loadFailed')}</ErrorAlert>
      </div>
    );
  }
  const shown = c.approved ?? c.latest;
  const path = `/ads/${encodeURIComponent(c.id)}`;
  return (
    <div>
      <BackLink href="/ads" label={t('ads.campaign.all')} testId="ads-back" />
      <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0 max-w-3xl">
          <h1 className="own-dir break-words text-3xl font-bold text-fg" dir="auto" data-testid="ad-heading"><Link href={path} className="hover:underline underline-offset-4">{c.name}</Link></h1>
          <MetaLine className="mt-1 text-fg-muted" locale={locale} parts={[adSponsorName(shown.sponsor, locale), adDaysText(shown, locale)]} />
        </div>
        <div>
          <div className="flex flex-wrap gap-2 sm:justify-end">
            <Link href={`${path}/report`} className={smallButtonClass} data-testid="ad-report-open">{t('ads.results.download')}</Link>
            {state?.canManage && (c.state === 'showing' || c.state === 'scheduled') && <StopCampaign id={c.id} name={c.name} label={t('ads.results.stop')} />}
          </div>
          <InReport results={results} t={t} />
        </div>
      </div>
      <CampaignResults results={results} t={t} locale={locale} />
    </div>
  );
}
