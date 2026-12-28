'use client';
import { useState } from 'react';
import Image from 'next/image';
import { X } from 'lucide-react';
import { fillTemplate } from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { useLanguage } from '@/hooks/useLanguage';
import { avatarInitial } from '@/lib/avatar-initial';
import { channelOwnName } from '@/lib/channel-name';
import { channelPath, formatHandle } from '@/lib/channel-url';
import { formatAbsoluteDateTime, formatRelativeTime } from '@/lib/format/videoMeta';
import { resolveUrl } from '@/lib/utility';
import type { SubscribedChannel } from '@/services/api/subscriptions';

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
  busy: boolean;
  onUnsubscribe: (channel: SubscribedChannel, name: string) => void;
}

/** One subscribed channel on "My Subscriptions": who, what is new, and the way out. */
export function SubscribedChannelRow({ channel, busy, onUnsubscribe }: Props) {
  const { t, lang } = useLanguage();
  const s = t.subscriptions;
  const name = channelOwnName(channel, lang) || formatHandle(channel.handle) || t.channel.unnamed;
  const time = formatRelativeTime(channel.latestVideoAt, lang);

  return (
    <li className="flex items-center gap-3 px-3 py-3 sm:gap-4 sm:px-5" data-testid="subscription-item" data-channel-id={channel.id}>
      <Link href={channelPath(lang, channel)} className="flex min-w-0 flex-1 items-center gap-3 sm:gap-4">
        <SubscribedAvatar avatarUrl={channel.avatarUrl} name={name} size={48} />
        <span className="min-w-0 flex-1">
          <span role="heading" aria-level={2} dir="auto" className="own-dir block truncate text-start text-base font-semibold text-[var(--fanous-color-text-primary)]">{name}</span>
          <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm text-[var(--fanous-color-text-secondary)]">
            {channel.isLive && <span className="sub-live" data-testid="subscription-live">{s.liveBadge}</span>}
            <span
              className={channel.hasNew ? 'inline-flex items-center gap-1.5 font-medium text-[var(--fanous-color-text-primary)]' : undefined}
              title={channel.latestVideoAt ? formatAbsoluteDateTime(channel.latestVideoAt, lang) : undefined}
              data-testid={channel.hasNew ? 'subscription-new' : undefined}
            >
              {channel.hasNew && <span className="sub-dot" aria-hidden="true" />}
              {time ? fillTemplate(lang, channel.hasNew ? s.newVideo : s.latestVideo, { time }) : s.noPublicVideos}
            </span>
          </span>
        </span>
      </Link>
      <button
        type="button"
        className="b b-secondary b-sm shrink-0 max-sm:!h-10 max-sm:!w-10 max-sm:!px-0"
        onClick={() => onUnsubscribe(channel, name)}
        disabled={busy}
        aria-label={fillTemplate(lang, s.unsubscribeFrom, { name })}
      >
        <X aria-hidden="true" />
        <span className="hidden sm:inline">{s.unsubscribe}</span>
      </button>
    </li>
  );
}
