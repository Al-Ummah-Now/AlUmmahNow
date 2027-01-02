import type { AdExclusionType } from '@al-ummah/shared-types';
import { getNoAds } from '@/lib/api/ads';
import { getAdminSession } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { canManageAds } from '@/lib/roles';
import { NoAds } from './NoAds';

/** The switch for who manages ads. Left out when it can't be read: the page is about more than ads. */
export async function NoAdsCard({ type, id }: { type: AdExclusionType; id: string }) {
  if (!canManageAds((await getAdminSession())?.user.role)) return null;
  const excluded = await getNoAds(type, id).catch((error: unknown) => {
    logger.warn('[ads] Whether it is without ads was not loaded', { type, id, error: error instanceof Error ? error.message : String(error) });
    return null;
  });
  return excluded === null ? null : <NoAds type={type} id={id} excluded={excluded} />;
}
