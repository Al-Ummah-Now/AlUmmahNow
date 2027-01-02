import { ErrorAlert } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { getAdsHistory } from '@/lib/api/ads';
import { requireTab } from '@/lib/area-access';
import { AdsHistory } from '../AdsHistory';
import { AdsFrame } from '../frame';
import { loaded } from '../load';

export const dynamic = 'force-dynamic';

/** Ads › History: the latest changes to sponsors, campaigns, platforms and where ads are off. */
export default async function AdsHistoryPage() {
  if (!(await requireTab('/ads', 'history'))) return null;
  const { t } = await getI18n();
  const history = await loaded('history', () => getAdsHistory({ limit: 50 }));
  return <AdsFrame>{history ? <AdsHistory history={history} /> : <ErrorAlert testId="ads-load-error">{t('ads.loadFailed')}</ErrorAlert>}</AdsFrame>;
}
