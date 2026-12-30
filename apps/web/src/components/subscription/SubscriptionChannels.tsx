'use client';
import { useEffect, useRef } from 'react';
import { ChevronRight, RefreshCw, Tv } from 'lucide-react';
import { fillTemplate } from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { RailFrame } from '@/components/home/RailFrame';
import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';
import { useLanguage } from '@/hooks/useLanguage';
import { channelOwnName } from '@/lib/channel-name';
import { channelPath, formatHandle } from '@/lib/channel-url';
import type { SubscriptionRow } from '@/lib/subscriptions/menu-store';
import type { MenuChannel } from '@/services/api/subscriptions';
import { SubscribedAvatar } from './SubscribedChannelRow';

const AVATAR = 72;
/** The next page is read this far before the end of the row comes into view */
const AHEAD = '0px 600px';

function ChannelTile({ channel }: { channel: MenuChannel }) {
  const { t, lang } = useLanguage();
  const s = t.subscriptions;
  const name = channelOwnName(channel, lang) || formatHandle(channel.handle) || t.channel.unnamed;
  const spoken = channel.isLive ? s.channelLiveNow : channel.hasNew ? s.channelHasNew : null;
  return (
    <li>
      <Link
        href={channelPath(lang, channel)}
        className="sub-tile"
        title={name}
        aria-label={spoken ? fillTemplate(lang, spoken, { name }) : name}
        data-testid="subscription-channel"
        data-channel-id={channel.id}
      >
        <span className="sub-tile-av" data-live={channel.isLive || undefined}>
          <SubscribedAvatar avatarUrl={channel.avatarUrl} name={name} size={AVATAR} />
          {channel.isLive ? <span className="sub-live">{s.liveBadge}</span> : channel.hasNew && <span className="sub-dot" aria-hidden="true" />}
        </span>
        <span className="sub-tile-name street-plate text-center" dir="auto">{name}</span>
      </Link>
    </li>
  );
}

/** Stands where the next page goes, and asks for it when it comes near. */
function MoreTile({ pages, failed, onMore }: { pages: number; failed: boolean; onMore: () => void }) {
  const { t } = useLanguage();
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    const tile = ref.current;
    if (!tile || failed) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onMore();
    }, { root: tile.parentElement, rootMargin: AHEAD });
    observer.observe(tile);
    return () => observer.disconnect();
  }, [pages, failed, onMore]);
  return (
    <li ref={ref} aria-hidden={failed ? undefined : true}>
      {failed ? (
        <button type="button" className="sub-tile" onClick={onMore} aria-label={`${t.subscriptions.loadMoreFailed} ${t.subscriptions.tryAgain}`} data-testid="subscription-channels-more-retry">
          <span className="sub-tile-icon"><RefreshCw aria-hidden="true" /></span>
          <span className="sub-tile-name street-plate text-center">{t.subscriptions.tryAgain}</span>
        </button>
      ) : <SkeletonTile />}
    </li>
  );
}

const SkeletonTile = () => (
  <span className="sub-tile">
    <span className="sk !rounded-full" style={{ width: AVATAR, height: AVATAR }} />
    {/* As tall as a name */}
    <span className="sub-tile-name"><span className="sk block h-3.5 w-16" /></span>
  </span>
);

/**
 * The channels the member subscribes to, at the top of the Subscriptions page: live first, then those with new
 * videos (the server's order). It loads, fails and is tried again on its own; the videos never wait for it.
 */
export function SubscriptionChannels({ row }: { row: SubscriptionRow }) {
  const { t, lang } = useLanguage();
  const { isChannelBlocked } = useViewerBlocks();
  const { menu, failed, more, refresh, loadMore } = row;
  if (menu?.total === 0) return null;
  const s = t.subscriptions;
  const manage = `/${lang}/subscriptions/manage`;
  const channels = (menu?.data ?? []).filter((channel) => !isChannelBlocked(channel.id));

  return (
    <div className="hr-subs">
      <RailFrame
        icon={Tv}
        heading={s.yourChannels}
        headingHref={manage}
        headingId="subscription-channels"
        testId="subscription-channels"
        subtitle={menu
          ? <span data-testid="subscription-channels-count">{fillTemplate(lang, s.channelsCount, { count: menu.total })}</span>
          : !failed && <span className="sk inline-block h-3 w-20" aria-hidden="true" />}
        previousLabel={t.rails.previousChannels}
        nextLabel={t.rails.nextChannels}
        below={failed && (
          <div className="sub-row-failed c" role="alert">
            <p>{s.channelsFailed}</p>
            <button type="button" className="b b-secondary b-sm" onClick={refresh}>{s.tryAgain}</button>
          </div>
        )}
      >
        {failed ? null : !menu ? Array.from({ length: 6 }, (_, i) => (
          <li key={i} aria-hidden="true" data-testid={i === 0 ? 'subscription-channels-loading' : undefined}><SkeletonTile /></li>
        )) : [
          ...channels.map((channel) => <ChannelTile key={channel.id} channel={channel} />),
          menu.hasMore && <MoreTile key="more" pages={menu.pages} failed={more === 'failed'} onMore={loadMore} />,
          <li key="all">
            <Link href={manage} className="sub-tile" data-testid="subscription-channels-all">
              <span className="sub-tile-icon"><ChevronRight aria-hidden="true" /></span>
              <span className="sub-tile-name street-plate text-center">{s.menuAll}</span>
            </Link>
          </li>,
        ]}
      </RailFrame>
    </div>
  );
}
