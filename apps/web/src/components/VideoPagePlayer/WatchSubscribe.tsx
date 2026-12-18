'use client';

import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';
import { useEffect, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { Bell } from 'lucide-react';
import { useChannelSubscription } from '@/hooks/useChannelSubscription';
import { useLanguage } from '@/hooks/useLanguage';
import { formatSubscribers } from '@/lib/format/videoMeta';
import { loginRoutePath } from '@/lib/auth/silent-sign-in';

interface WatchChannelMetaProps {
  channelId: string;
  /** The channel name, already a link to the channel page */
  name: ReactNode;
  /** The viewer's user id; null when signed out */
  viewerId: string | null;
  /** The session is still loading: neither signed in nor signed out yet */
  authLoading: boolean;
  /** Owner of the video's channel: the owner sees the count but no Subscribe */
  ownerUserId?: string;
  /** Count shown until the status answers (the last one, across an account change) */
  initialCount?: number;
  onCount?: (count: number) => void;
}

/**
 * The watch page's channel name with its subscriber count, then Subscribe.
 * The status endpoint answers anonymous requests too, so signed-out viewers get
 * the real count without waiting for the session. VideoDetails keys this by
 * account, so signing in or switching accounts checks the status again.
 */
export function WatchChannelMeta({ channelId, name, viewerId, authLoading, ownerUserId, initialCount, onCount }: WatchChannelMetaProps) {
  const { t, lang } = useLanguage();
  const pathname = usePathname();
  // usePathname drops the query, and the legacy watch route (/video?vid=<id>,
  // which the video cards link to) keeps the video id there: read it after
  // mount so sign-in comes back to this video, not an empty /video.
  const [search, setSearch] = useState('');
  useEffect(() => {
    setSearch(window.location.search);
  }, [pathname]);
  // A channel the viewer blocked: no Subscribe (blocking ended the subscriptions)
  const blocked = useViewerBlocks().isChannelBlocked(channelId);
  const { isSubscribed, subscriberCount, isChecking, isUpdating, error, toggle } = useChannelSubscription({
    channelId,
    enabled: !blocked,
    initialSubscriberCount: initialCount,
  });
  useEffect(() => {
    if (subscriberCount !== undefined) onCount?.(subscriberCount);
  }, [subscriberCount, onCount]);
  const isOwner = !!viewerId && !!ownerUserId && viewerId === ownerUserId;

  let action: ReactNode = null;
  if (isOwner || blocked) {
    // No subscribing to your own channel (the channel page hides it too), nor to one you blocked
  } else if (!authLoading && !viewerId) {
    // A plain link, not a button or next/link: a full navigation to the login
    // route, which starts sign-in and comes back to this video
    action = (
      <a
        href={loginRoutePath(pathname ? `${pathname}${search}` : `/${lang}`, lang)}
        className="b b-primary b-sm watch-sub"
        data-testid="watch-subscribe"
        data-state="signed-out"
      >
        {t.channel.subscribe}
      </a>
    );
  } else {
    const busy = authLoading || isChecking || isUpdating;
    action = (
      <div className="watch-sub-wrap">
        <button
          type="button"
          onClick={() => { void toggle(); }}
          disabled={busy}
          aria-pressed={isSubscribed}
          aria-busy={busy || undefined}
          className={`b b-sm watch-sub ${isSubscribed ? 'b-secondary' : 'b-primary'}`}
          data-testid="watch-subscribe"
          data-state={isSubscribed ? 'subscribed' : 'not-subscribed'}
        >
          {isSubscribed && <Bell aria-hidden="true" />}
          {isSubscribed ? t.channel.subscribed : t.channel.subscribe}
        </button>
        {error && (
          <p className="watch-sub-error" role="alert" data-testid="watch-subscribe-error">
            {error === 'auth' ? t.errors.loginRequired : t.errors.failedToUpdate}
          </p>
        )}
      </div>
    );
  }

  return (
    <>
      <div className="watch-channel-meta">
        {name}
        <span className="watch-subs" data-testid="watch-subscriber-count" aria-busy={subscriberCount === undefined || undefined}>
          {subscriberCount === undefined ? ' ' : formatSubscribers(subscriberCount, lang === 'ar' ? 'ar' : 'en')}
        </span>
      </div>
      {action}
    </>
  );
}
