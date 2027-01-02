import { AD_CAMPAIGN_STATES, AD_CAMPAIGN_STATE_LABELS, type AdCampaignState } from '@al-ummah/shared-types';
import { CampaignsTable } from '@/components/ads/CampaignsTable';
import { ShowAds } from '@/components/ads/ShowAds';
import { FilterForm } from '@/components/content/FilterForm';
import { EmptyState } from '@/components/content/parts';
import { firstParam, pickParams, type SearchParams } from '@/components/content/query';
import { TablePager } from '@/components/list/TablePager';
import { ErrorAlert } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { getAdsState, listAdCampaigns } from '@/lib/api/ads';
import { listFeatures } from '@/lib/api/features';
import { requireTab } from '@/lib/area-access';
import { tablePageSize } from '@/lib/list/page-size-server';
import { AdsFrame } from './frame';
import { loaded } from './load';

export const dynamic = 'force-dynamic';

/** Ads › Campaigns, the area's own page: the switch, and every campaign with what it is doing now. */
export default async function AdsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  if (!(await requireTab('/ads', 'campaigns'))) return null;
  const { t, locale } = await getI18n();
  const sp = await searchParams;
  const values = pickParams(sp, { state: AD_CAMPAIGN_STATES, deleted: ['1'] });
  const cursor = firstParam(sp.cursor);
  const limit = await tablePageSize('ads', sp);
  const [state, features, page] = await Promise.all([
    loaded('state', getAdsState),
    loaded('switch', listFeatures),
    loaded('campaigns', () => listAdCampaigns({ state: values.state as AdCampaignState | undefined, deleted: values.deleted === '1', cursor, limit })),
  ]);
  const feature = features?.items.find((f) => f.key === 'ads');
  const filtered = !!(values.state || values.deleted || cursor);
  return (
    <AdsFrame>
      {feature && <ShowAds key={feature.version} feature={feature} />}
      <FilterForm
        action="/ads"
        label={t('ads.campaign.filter')}
        testId="ads-filter"
        values={values}
        className="mb-4"
        fields={[
          { kind: 'select', name: 'state', label: t('ads.campaign.status'), options: AD_CAMPAIGN_STATES.map((value) => ({ value, label: AD_CAMPAIGN_STATE_LABELS[value][locale] })) },
          { kind: 'flag', name: 'deleted', value: '1', label: t('ads.campaign.deletedOnly') },
        ]}
      />
      {!page ? (
        <ErrorAlert testId="ads-load-error">{t('ads.loadFailed')}</ErrorAlert>
      ) : (
        <>
          {page.items.length ? <CampaignsTable campaigns={page.items} canManage={state?.canManage === true} /> : <EmptyState>{t(filtered ? 'ads.campaign.noMatch' : 'ads.campaign.empty')}</EmptyState>}
          <TablePager table="ads" position={{ kind: 'cursor', cursor: cursor ?? null, nextCursor: page.next }} pageSize={limit} shown={page.items.length} />
        </>
      )}
    </AdsFrame>
  );
}
