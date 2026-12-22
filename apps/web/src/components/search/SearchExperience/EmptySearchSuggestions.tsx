'use client';

import { useEffect, useState } from 'react';
import type { ExploreResponse } from '@al-ummah/shared-types';
import { getExploreData } from '@/lib/api/search';
import { CategoryGrid, NewChannelsSection, visibleCategories } from '@/components/explore/ExploreSections';
import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';

/** Optional discovery links. A failed request leaves the search message and actions alone. */
export default function EmptySearchSuggestions() {
  const { isChannelBlocked } = useViewerBlocks();
  const [data, setData] = useState<ExploreResponse | null>(null);
  useEffect(() => {
    let active = true;
    void getExploreData().then(result => {
      if (active && result?.success) setData(result);
    });
    return () => { active = false; };
  }, []);

  if (!data) return null;
  const channels = (data.newChannels ?? []).filter(channel => !isChannelBlocked(channel.id)).slice(0, 6);
  const categories = visibleCategories(data.categories ?? []).slice(0, 8);
  return (
    <>
      {channels.length > 0 && <NewChannelsSection channels={channels} />}
      <CategoryGrid categories={categories} />
    </>
  );
}
