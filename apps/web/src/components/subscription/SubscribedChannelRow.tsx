'use client';
import { useState } from 'react';
import Image from 'next/image';
import { UserCheck } from 'lucide-react';
import { fillTemplate } from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { useLanguage } from '@/hooks/useLanguage';
import { avatarInitial } from '@/lib/avatar-initial';
import { channelOwnName } from '@/lib/channel-name';
import { channelPath, formatHandle } from '@/lib/channel-url';
import { formatAbsoluteDateTime, formatRelativeTime, formatSubscribers } from '@/lib/format/videoMeta';
import type { ChannelView } from '@/lib/subscriptions/view-choice';
import { resolveUrl } from '@/lib/utility';
import type { SubscribedChannel } from '@/services/api/subscriptions';
import '@/theme/home-rails.css';

/** The channel's picture, or the first letter of its name (the side menu shows the same). */
export function SubscribedAvatar({ avatarUrl, name, size }: { avatarUrl?: string; name: string; size: number }) {
  /** The address that did not load; another one is tried */
  const [failed, setFailed] = useState<string>();
  return (
    <span className="sub-av" style={{ width: size, height: size, fontSize: Math.round(size * 0.42) }} data-testid="subscription-avatar" aria-hidden="true">
      {avatarUrl && avatarUrl !== failed ? <Image src={resolveUrl(avatarUrl)} onError={() => setFailed(avatarUrl)} alt="" width={size} height={size} className="h-full w-full object-cover" /> : avatarInitial(name)}
    </span>
  );
}

interface Props {
  channel: SubscribedChannel;
  view: ChannelView;
  busy: boolean;
  onUnsubscribe: (channel: SubscribedChannel, name: string) => void;
}

/** One subscribed channel on "All subscriptions", as a card or a row: who, what is new, and the way out. */
export function SubscribedChannelItem({ channel, view, busy, onUnsubscribe }: Props) {
  const { t, lang } = useLanguage();
  const s = t.subscriptions;
  const name = channelOwnName(channel, lang) || formatHandle(channel.handle) || t.channel.unnamed;
  const time = formatRelativeTime(channel.latestVideoAt, lang);
  const spoken = channel.isLive ? s.channelLiveNow : channel.hasNew ? s.channelHasNew : null;
  const grid = view === 'grid';
  const handle = formatHandle(channel.handle);
  const subscribers = channel.subscribersCount ? formatSubscribers(channel.subscribersCount, lang) : null;

  return (
    <li className={grid ? 'sub-card c' : 'sub-line'} data-testid="subscription-item" data-channel-id={channel.id}>
      <span className="sub-tile-av" data-live={channel.isLive || undefined}>
        <SubscribedAvatar avatarUrl={channel.avatarUrl} name={name} size={grid ? 96 : 56} />
        {channel.isLive ? <span className="sub-live" aria-hidden="true" data-testid="subscription-live">{s.liveBadge}</span>
          : channel.hasNew && <span className="sub-dot" aria-hidden="true" data-testid="subscription-new" />}
      </span>
      <div className="sub-who">
        <h2>
          {/* The link covers the whole card or row; the button stands above it */}
          <Link href={channelPath(lang, channel)} className="sub-open" aria-label={spoken ? fillTemplate(lang, spoken, { name }) : name}>
            <span dir="auto" className={grid ? 'sub-name text-center' : 'own-dir sub-name'}>{name}</span>
          </Link>
        </h2>
        {(subscribers || (!grid && handle)) && (
          <p className="sub-meta">
            {!grid && handle && <span dir="ltr" className="sub-handle">{handle}</span>}
            {subscribers && <span>{subscribers}</span>}
          </p>
        )}
        {!grid && time && channel.latestVideoAt && (
          <p className="sub-meta" title={formatAbsoluteDateTime(channel.latestVideoAt, lang)}>{fillTemplate(lang, channel.hasNew ? s.newVideo : s.latestVideo, { time })}</p>
        )}
      </div>
      <button
        type="button"
        className="sub-out b b-secondary b-sm"
        onClick={() => onUnsubscribe(channel, name)}
        disabled={busy}
        aria-label={`${t.channel.subscribed}. ${fillTemplate(lang, s.unsubscribeFrom, { name })}`}
      >
        <UserCheck aria-hidden="true" />
        <span>{t.channel.subscribed}</span>
      </button>
    </li>
  );
}

/** Its place while loading. */
export const SubscribedChannelSkeleton = ({ view }: { view: ChannelView }) => (
  <li className={view === 'grid' ? 'sub-card c' : 'sub-line'}>
    <span className="sk shrink-0 !rounded-full" style={view === 'grid' ? { width: 96, height: 96 } : { width: 56, height: 56 }} />
    <span className={`sub-who grid gap-2 ${view === 'grid' ? 'justify-items-center' : ''}`}><span className="sk h-4 w-3/5" /><span className="sk h-3 w-2/5" /></span>
    <span className={`sub-out sk h-11 !rounded-full sm:w-32 ${view === 'grid' ? 'w-32' : 'w-11'}`} />
  </li>
);
