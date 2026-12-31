'use client';

/**
 * Moving between Shorts in the tall player: the next one (a playlist's or a channel's own first, then the public
 * list), and back through the ones seen here. A move replaces the page's address, so the browser's Back, like the
 * player's own, leaves the player for where it was opened (wiki AUN-FEED-RANKING §10.4, SH19-SH23).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { getLocalizedValue, type VideoObject } from '@al-ummah/shared-types';
import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';
import type { PlaylistPlayback } from '@/hooks/usePlaylistPlayback';
import type { CursorPage } from '@/hooks/useCursorList';
import { getChannelShorts } from '@/lib/api/channels';
import { creditNames } from '@/lib/collaborations/credit';
import { logger } from '@/lib/logger-client';
import { navigateOrLoad } from '@/lib/navigation/navigate-or-load';
import { getApiUrl } from '@/lib/runtime-config';
import { SHORTS_PAGE_LIMIT } from '@/lib/home/shorts';
import { ShortsQueue, feedReader, type QueueShort } from '@/lib/shorts/queue';
import { removeUnwantedChars } from '@/lib/utility';
import { requestAutoplay } from '@/lib/video/autoplay-intent';
import type { UpNext } from '@/lib/video/player-ui';

const CHANNEL_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface ShortsMoves {
  canPrevious: boolean;
  /** The list is over: the player stays on this Short */
  atEnd: boolean;
  busy: boolean;
  /** Only blocked channels' Shorts in what a move read, and the list goes on: say so */
  keepLooking: boolean;
  previous: () => void;
  next: (opts?: { auto?: boolean }) => void;
  /** What plays after this one, for the player's own Next and end screen */
  upNext: UpNext | null;
  nextId: string | null;
}

export function useShortsMoves(id: string, lang: string, enabled: boolean, playback: PlaylistPlayback): ShortsMoves {
  const router = useRouter();
  const from = useSearchParams()?.get('channel') ?? null;
  const channel = from && CHANNEL_ID.test(from) ? from : null;
  const { isChannelBlocked } = useViewerBlocks();
  const hidden = useCallback((item: QueueShort) => isChannelBlocked(item.channelId ?? null), [isChannelBlocked]);
  const queue = useRef<{ key: string | null; list: ShortsQueue } | null>(null);
  const [trail, setTrail] = useState<string[]>([]);
  const [upcoming, setUpcoming] = useState<{ after: string; item: QueueShort | null | undefined } | null>(null);
  const [looked, setLooked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const list = useCallback(() => {
    if (!queue.current || queue.current.key !== channel || !queue.current.list.has(id)) {
      queue.current = {
        key: channel,
        list: new ShortsQueue(id, feedReader(getApiUrl()), channel
          ? async (after) => {
              const page: CursorPage<VideoObject> | null = await getChannelShorts(channel, { limit: SHORTS_PAGE_LIMIT, cursor: after });
              return page ? { data: page.data ?? [], cursor: page.cursor || null } : null;
            }
          : undefined),
      };
    }
    return queue.current.list;
  }, [channel, id]);

  // The Short that is open; none once the player is closed. An answer that comes later than that moves nothing
  const open = useRef<string | null>(id);
  useEffect(() => {
    open.current = id;
    return () => { open.current = null; };
  }, [id]);

  const inPlaylist = playback.active && (playback.queue.status !== 'ready' || playback.canNext);

  useEffect(() => {
    if (!enabled) return;
    setTrail((seen) => {
      const at = seen.indexOf(id);
      return at >= 0 ? seen.slice(0, at + 1) : [...seen, id];
    });
  }, [enabled, id]);

  // What comes next is known before it is asked for
  useEffect(() => {
    if (!enabled || inPlaylist) return undefined;
    let current = true;
    const shorts = list();
    shorts.next(id, hidden)
      .then((item) => {
        if (current) setUpcoming({ after: id, item });
        return shorts.readAhead(id);
      })
      .catch((error) => logger.warn('[Shorts] the next Shorts cannot be read', { id, error }));
    return () => { current = false; };
  }, [enabled, hidden, id, inPlaylist, list]);

  const go = useCallback((to: string, auto = false) => {
    requestAutoplay(to, { auto });
    const query = channel ? `?channel=${encodeURIComponent(channel)}` : '';
    navigateOrLoad((href) => router.replace(href, { scroll: false }), `/${lang}/shorts/${encodeURIComponent(to)}${query}`);
  }, [channel, lang, router]);

  const next = useCallback((opts?: { auto?: boolean }) => {
    if (playback.active && playback.canNext) {
      playback.next();
      return;
    }
    if (busy) return;
    setBusy(true);
    setLooked(null);
    // Back changes the address before the page is gone
    const address = window.location.pathname;
    list().next(id, hidden)
      .then((item) => {
        if (open.current !== id || window.location.pathname !== address) return;
        setUpcoming({ after: id, item });
        if (item === undefined) setLooked(id);
        else if (item) go(item.id, opts?.auto);
      })
      .catch((error) => logger.warn('[Shorts] the next Short failed', { id, error }))
      .finally(() => setBusy(false));
  }, [busy, go, hidden, id, list, playback]);

  const at = trail.indexOf(id);
  const before = at > 0 ? trail[at - 1] : null;
  const previous = useCallback(() => {
    if (playback.active && playback.canPrevious) playback.previous();
    else if (before) go(before);
  }, [before, go, playback]);

  const item = upcoming?.after === id ? upcoming.item : undefined;
  const upNext = useMemo<UpNext | null>(() => {
    if (inPlaylist) return playback.upNext;
    if (!item) return null;
    return {
      title: removeUnwantedChars(getLocalizedValue(item.titleLocalized, item.title ?? '', lang)),
      channel: creditNames(item as Parameters<typeof creditNames>[0], lang),
      thumbnail: item.thumbnailUrl || undefined,
      go: (opts) => go(item.id, opts?.auto === true),
    };
  }, [go, inPlaylist, item, lang, playback.upNext]);

  return {
    canPrevious: (playback.active && playback.canPrevious) || !!before,
    atEnd: !inPlaylist && item === null,
    busy,
    keepLooking: !inPlaylist && !busy && looked === id,
    previous,
    next,
    upNext,
    nextId: inPlaylist ? playback.nextVideo?.id ?? null : item?.id ?? null,
  };
}
