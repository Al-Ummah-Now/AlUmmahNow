import { HydrationBoundary, QueryClient, dehydrate } from '@tanstack/react-query';
import { getContentPermissions, listVideos } from '@/lib/api/content';
import type { SearchParams } from '@/components/content/query';
import { listKey, permissionsKey } from '@/lib/list/keys';
import { parsePageSize } from '@/lib/list/page-size';
import { tablePageSize } from '@/lib/list/page-size-server';
import { parseListParams, serializeListParams } from '@/lib/list/params';
import Link from '@/components/AppLink';
import { getI18n } from '@/i18n/server';
import { listFeatures } from '@/lib/api/features';
import { VersionReloadRequest } from '@/components/VersionReloadRequest';
import { logger } from '@/lib/logger';
import { VIDEO_LIST_SPEC, VIDEO_RESOURCE } from './list-spec';
import { VideosList } from './VideosList';

export const dynamic = 'force-dynamic';

/**
 * The Videos list. The browser fetches and caches the list (VideosList); this
 * server page only puts the first page for the URL's filters and the admin's
 * permissions in that cache, so a link or a reload shows rows at once. A read
 * that fails here is left to the browser, which retries and shows the error.
 */
export default async function VideosPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const values = parseListParams(VIDEO_LIST_SPEC, sp);
  // The size the admin last chose for this table when the URL has none
  const rememberedSize = await tablePageSize('videos', {});
  const pageSize = parsePageSize(values.pageSize) ?? rememberedSize;
  const client = new QueryClient();
  const [list, permissions, features] = await Promise.allSettled([listVideos({ ...values, pageSize }), getContentPermissions(), listFeatures()]);
  if (list.status === 'fulfilled') client.setQueryData(listKey(VIDEO_RESOURCE, serializeListParams(VIDEO_LIST_SPEC, values), pageSize), list.value);
  else logger.warn('[videos] First page not prefetched', { error: list.reason instanceof Error ? list.reason.message : String(list.reason) });
  if (permissions.status === 'fulfilled') client.setQueryData(permissionsKey, permissions.value);

  const { locale } = await getI18n();
  const showDuplicates = permissions.status === 'fulfilled' && permissions.value.includes('videos:manage') &&
    features.status === 'fulfilled' && features.value.items.some((item) => item.key === 'duplicates' && item.effective && item.ready);

  return (
    <HydrationBoundary state={dehydrate(client)}>
      {features.status === 'fulfilled' && features.value.needsReload && <VersionReloadRequest />}
      {showDuplicates && <Link href="/videos/duplicates" className="b b-secondary mb-4" data-testid="videos-duplicates-link">
        {locale === 'ar' ? 'المرئيات المكرّرة' : 'Duplicates'}
      </Link>}
      <VideosList pageSize={rememberedSize} />
    </HydrationBoundary>
  );
}
