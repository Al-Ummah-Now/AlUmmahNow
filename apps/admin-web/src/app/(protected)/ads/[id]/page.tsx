import { adReasonText } from '@al-ummah/shared-types';
import { CampaignActions } from '@/components/ads/CampaignActions';
import { CampaignFacts } from '@/components/ads/CampaignFacts';
import { AdStateChip } from '@/components/ads/CampaignsTable';
import Link from '@/components/AppLink';
import { UserName } from '@/components/audit/UserName';
import { BackLink, Notice, smallButtonClass } from '@/components/content/parts';
import { firstParam, type SearchParams } from '@/components/content/query';
import { HelpCard } from '@/components/help/HelpCard';
import { LocalTime } from '@/components/LocalTime';
import { ErrorAlert, cardClass } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { adsLinkKey } from '@/lib/ads/history';
import { adSponsorName } from '@/lib/ads/model';
import { getAdCampaign, getAdsHistory, getAdsState, getAdSponsor } from '@/lib/api/ads';
import { requireTab } from '@/lib/area-access';
import { AdsHistory } from '../AdsHistory';
import { loaded } from '../load';

export const dynamic = 'force-dynamic';

/** One campaign: the version people see, the newer one if there is any, what can be done with it, and its history. */
export default async function AdPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  if (!(await requireTab('/ads', 'campaigns'))) return null;
  const { id } = await params;
  const { t, locale } = await getI18n();
  const [data, state, history] = await Promise.all([loaded('campaign', async () => ({ campaign: await getAdCampaign(id) })), loaded('state', getAdsState), loaded('history', () => getAdsHistory({ id }))]);
  const c = data?.campaign;
  if (!c) {
    return (
      <div>
        <BackLink href="/ads" label={t('ads.campaign.all')} testId="ads-back" />
        <ErrorAlert testId="ads-load-error">{t(data ? 'ads.errors.not_found' : 'ads.loadFailed')}</ErrorAlert>
      </div>
    );
  }
  const refused = (await loaded('sponsor', () => getAdSponsor(c.sponsorId)))?.refused;
  const linkUnseen = firstParam((await searchParams).link) === 'unseen';
  return (
    <div>
      <BackLink href="/ads" label={t('ads.campaign.all')} testId="ads-back" />
      <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0 max-w-3xl">
          <h1 className="own-dir [overflow-wrap:anywhere] text-3xl font-bold text-fg" dir="auto" data-testid="ad-heading">{c.name}</h1>
          <p className="mt-1 text-fg-muted [overflow-wrap:anywhere]">{adSponsorName(c.latest.sponsor, locale)}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {c.approvedRevision !== null && <Link href={`/ads/${encodeURIComponent(c.id)}/results`} className={smallButtonClass} data-testid="ad-results-open">{t('ads.results.open')}</Link>}
          <AdStateChip state={c.state} large />
        </div>
      </div>
      {c.deletedAt && <Notice tone="warn">{t('ads.campaign.deletedNote')}</Notice>}
      {refused && <Notice tone="bad" testId="ad-sponsor-refused">{t('ads.campaign.sponsorRefused', { reason: adReasonText(refused.reason, locale) })}</Notice>}
      {linkUnseen && <Notice tone="warn" testId="ad-link-unseen">{t('ads.campaign.linkUnseen')}</Notice>}
      {c.link.problem && <Notice tone="bad" testId="ad-link-problem">{t('ads.campaign.linkProblem', { problem: t(adsLinkKey(c.link.problem)) })}</Notice>}
      {c.stopped && (
        <Notice tone="warn" testId="ad-stopped">
          <p>{t('ads.campaign.stoppedNote', { reason: adReasonText(c.stopped.reason, locale) })}</p>
          <p className="text-sm"><UserName id={c.stopped.by} showEmail={false} />{t('common.sep')}<LocalTime value={c.stopped.at} withTime /></p>
        </Notice>
      )}
      {state?.canManage && <div className="mb-4"><CampaignActions campaign={c} sponsorRefused={!!refused} /></div>}
      <div className={`mb-4 grid gap-4 ${c.approved ? 'lg:grid-cols-2' : 'max-w-2xl'}`}>
        {c.approved && (
          <HelpCard help="ads.campaign" className={cardClass} data-testid="ad-approved">
            <h2 className="mb-3 text-lg font-semibold text-fg">{t('ads.campaign.approvedVersion')}</h2>
            <CampaignFacts revision={c.approved} t={t} locale={locale} />
          </HelpCard>
        )}
        <HelpCard help="ads.campaign" className={cardClass} data-testid="ad-latest">
          <h2 className="mb-3 text-lg font-semibold text-fg">{t(c.approved ? 'ads.campaign.newVersion' : 'ads.campaign.whatPeopleSee')}</h2>
          <CampaignFacts revision={c.latest} t={t} locale={locale} />
        </HelpCard>
      </div>
      {history ? <AdsHistory history={history} one /> : <ErrorAlert>{t('ads.loadFailed')}</ErrorAlert>}
    </div>
  );
}
