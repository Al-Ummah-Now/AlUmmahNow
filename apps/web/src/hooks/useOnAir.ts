'use client';

import { useQuery } from '@tanstack/react-query';
import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';
import { listOnAir } from '@/lib/live/api';
import { ON_AIR_POLL_MS, type OnAirQuery, type OnAirStream } from '@/lib/live/on-air';

interface OnAirOptions {
  /** What the server put in the page; missing when it could not read it */
  initial?: OnAirStream[];
  /** The server left an image out: ask at once */
  initialPartial?: boolean;
  enabled?: boolean;
  /** Whose subscriptions (`subscribed`): another account asks again */
  userId?: string;
}

/**
 * Who is live, kept up to date while the page is in view, without the channels the viewer blocked.
 * A plain GET: a server action would hold back a navigation started meanwhile.
 */
export function useOnAir(query: OnAirQuery, { initial, initialPartial = false, enabled = true, userId }: OnAirOptions = {}): { streams: OnAirStream[]; pending: boolean } {
  const { filter } = useViewerBlocks();
  const { data, isPending } = useQuery({
    queryKey: ['on-air', query, userId ?? null],
    queryFn: ({ signal }) => listOnAir(query, signal),
    enabled,
    initialData: initial,
    initialDataUpdatedAt: initialPartial ? 0 : undefined,
    staleTime: ON_AIR_POLL_MS / 2,
    refetchInterval: ON_AIR_POLL_MS,
    refetchOnWindowFocus: true,
  });
  return { streams: enabled ? filter(data ?? [], (s) => ({ channelId: s.channelId })) : [], pending: enabled && isPending };
}
