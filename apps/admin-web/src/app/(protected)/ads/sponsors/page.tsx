import { AddSponsor, SponsorsTable } from '@/components/ads/SponsorsTable';
import { FilterForm } from '@/components/content/FilterForm';
import { EmptyState } from '@/components/content/parts';
import { firstParam, pickParams, type SearchParams } from '@/components/content/query';
import { TablePager } from '@/components/list/TablePager';
import { ErrorAlert } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { getAdsState, listAdSponsors } from '@/lib/api/ads';
import { requireTab } from '@/lib/area-access';
import { tablePageSize } from '@/lib/list/page-size-server';
import { AdsFrame } from '../frame';
import { loaded } from '../load';

export const dynamic = 'force-dynamic';

/** Ads › Sponsors: who an ad can be written for. */
export default async function AdSponsorsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  if (!(await requireTab('/ads', 'sponsors'))) return null;
  const { t } = await getI18n();
  const sp = await searchParams;
  const values = pickParams(sp, { deleted: ['1'] });
  const deleted = values.deleted === '1';
  const cursor = firstParam(sp.cursor);
  const limit = await tablePageSize('ads.sponsors', sp);
  const [state, page] = await Promise.all([loaded('state', getAdsState), loaded('sponsors', () => listAdSponsors({ deleted, cursor, limit }))]);
  const canManage = state?.canManage === true;
  return (
    <AdsFrame>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <FilterForm action="/ads/sponsors" label={t('ads.campaign.filter')} testId="ad-sponsors-filter" values={values} className="" fields={[{ kind: 'flag', name: 'deleted', value: '1', label: t('ads.campaign.deletedOnly') }]} />
        {canManage && <AddSponsor />}
      </div>
      {!page ? (
        <ErrorAlert testId="ads-load-error">{t('ads.loadFailed')}</ErrorAlert>
      ) : (
        <>
          {page.items.length ? <SponsorsTable sponsors={page.items} canManage={canManage} /> : <EmptyState>{t(deleted || cursor ? 'ads.sponsors.noMatch' : 'ads.sponsors.empty')}</EmptyState>}
          <TablePager table="ads.sponsors" position={{ kind: 'cursor', cursor: cursor ?? null, nextCursor: page.next }} pageSize={limit} shown={page.items.length} />
        </>
      )}
    </AdsFrame>
  );
}
