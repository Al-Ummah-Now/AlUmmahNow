import { AdsList } from '@/components/ads/AdsList';
import { ShowAds } from '@/components/ads/ShowAds';
import { ErrorAlert } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { getAds } from '@/lib/api/ads';
import { listFeatures } from '@/lib/api/features';
import { getAdminSession } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { canManageAds } from '@/lib/roles';

export const dynamic = 'force-dynamic';

/** Null when it could not be read (logged; the page says so). */
const loaded = <T,>(what: string, read: () => Promise<T>): Promise<T | null> =>
  read().catch((error: unknown) => {
    logger.error('[ads] Failed to load', { what, error: error instanceof Error ? error.message : String(error) });
    return null;
  });

/** Ads (docs/features/ads.md): the switch, and every ad. Admins and super admins only. */
export default async function AdsPage() {
  const [{ t }, session] = await Promise.all([getI18n(), getAdminSession()]);
  if (!canManageAds(session?.user.role)) return <ErrorAlert testId="ads-no-access">{t('ads.noAccess')}</ErrorAlert>;
  const [ads, features] = await Promise.all([loaded('ads', getAds), loaded('switch', listFeatures)]);
  if (!ads) return <ErrorAlert testId="ads-load-error">{t('ads.loadFailed')}</ErrorAlert>;
  const feature = features?.items.find((f) => f.key === 'ads');
  return (
    <AdsList ads={ads} title={t('nav.ads')}>
      {feature && <ShowAds key={feature.version} feature={feature} />}
    </AdsList>
  );
}
