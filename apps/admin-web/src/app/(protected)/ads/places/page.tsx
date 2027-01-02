import { AdExclusions, AdPlatforms } from '@/components/ads/AdPlaces';
import { firstParam, type SearchParams } from '@/components/content/query';
import { TablePager } from '@/components/list/TablePager';
import { ErrorAlert } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { getAdsState, listAdExclusions } from '@/lib/api/ads';
import { requireTab } from '@/lib/area-access';
import { tablePageSize } from '@/lib/list/page-size-server';
import { AdsFrame } from '../frame';
import { loaded } from '../load';

export const dynamic = 'force-dynamic';

/** Ads › Where ads show: the platforms, and the videos and channels without ads. */
export default async function AdPlacesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  if (!(await requireTab('/ads', 'places'))) return null;
  const { t } = await getI18n();
  const sp = await searchParams;
  const cursor = firstParam(sp.cursor);
  const limit = await tablePageSize('ads.exclusions', sp);
  const [state, page] = await Promise.all([loaded('state', getAdsState), loaded('exclusions', () => listAdExclusions({ cursor, limit }))]);
  const canManage = state?.canManage === true;
  return (
    <AdsFrame>
      {(!state || !page) && <ErrorAlert testId="ads-load-error">{t('ads.loadFailed')}</ErrorAlert>}
      {state && <AdPlatforms platforms={state.platforms} canManage={canManage} />}
      {page && (
        <>
          <AdExclusions exclusions={page.items} canManage={canManage} />
          <TablePager table="ads.exclusions" position={{ kind: 'cursor', cursor: cursor ?? null, nextCursor: page.next }} pageSize={limit} shown={page.items.length} />
        </>
      )}
    </AdsFrame>
  );
}
