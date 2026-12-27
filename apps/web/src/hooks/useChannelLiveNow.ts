'use client';

import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useOptionalAuth } from '@/components/AuthProvider/authContext';
import { listChannelLiveNow } from '@/lib/live/api';
import type { ChannelLiveStream } from '@/lib/live/channel-live';

/** How often an open channel page asks who is live: a start or an end shows within this time */
export const CHANNEL_LIVE_POLL_MS = 30_000;

/** Who looks at the page. What is read for one account is read anew for the next: a channel's team is given its private streams. */
export const useViewerId = (): string | null => useOptionalAuth()?.user?.id ?? null;

/**
 * The channel's streams on air, kept up to date while the page is in view. Everything on the page that
 * depends on it (live-now card, tab bar, Live tab) shares one request. undefined: not known (yet).
 */
export function useChannelLiveNow(channelId: string): ChannelLiveStream[] | undefined {
  const viewer = useViewerId();
  return useQuery({
    queryKey: ['channel-live-now', channelId, viewer],
    queryFn: ({ signal }) => listChannelLiveNow(channelId, signal),
    staleTime: CHANNEL_LIVE_POLL_MS / 2,
    refetchInterval: CHANNEL_LIVE_POLL_MS,
  }).data;
}

/** Counts up each time a stream of the channel starts or ends while the page is open. */
export function useChannelLiveChanges(channelId: string): number {
  const live = useChannelLiveNow(channelId);
  const key = live && `${channelId}:${live.map((s) => s.id).sort().join()}`;
  const last = useRef<string | undefined>(undefined);
  const [changes, setChanges] = useState(0);
  useEffect(() => {
    if (key === undefined) return;
    if (last.current !== undefined && last.current !== key && last.current.startsWith(`${channelId}:`)) setChanges((n) => n + 1);
    last.current = key;
  }, [key, channelId]);
  return changes;
}
