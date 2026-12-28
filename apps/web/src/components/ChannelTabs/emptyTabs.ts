import { HIDE_WHEN_EMPTY_TABS, type ChannelTabCounts, type ChannelTabCredits } from '@al-ummah/shared-types';

export type EmptyableTab = (typeof HIDE_WHEN_EMPTY_TABS)[number];

/**
 * Tabs a visitor does not see: Shorts, Live, Playlists, Community and Channels while they hold
 * nothing (#1669, no hollow pages), neither their own nor a collaboration. The owner sees every tab (that is where they add content);
 * without counts (the API could not read them) every tab shows.
 */
export function emptyTabs(counts: ChannelTabCounts | undefined, isOwner: boolean, hasCollaborations?: ChannelTabCredits): EmptyableTab[] {
  if (isOwner || !counts) return [];
  const credited: Partial<Record<EmptyableTab, boolean>> = hasCollaborations ?? {};
  return HIDE_WHEN_EMPTY_TABS.filter((tab) => counts[tab] === 0 && !credited[tab]);
}

