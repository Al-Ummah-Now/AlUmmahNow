'use client';
import { Tv } from 'lucide-react';
import Link from '@/components/common/AppLink';
import { SubscribedAvatar } from '@/components/subscription/SubscribedChannelRow';
import { useLanguage } from '@/hooks/useLanguage';
import { channelOwnName } from '@/lib/channel-name';
import { channelPath, formatHandle } from '@/lib/channel-url';
import { MENU_CHANNELS, useSubscriptionMenu } from '@/lib/subscriptions/menu-store';

/**
 * The open menu's subscribed channels: those live or with new videos first. In the collapsed rail there is
 * no room for names, so it is not there, and nothing is read until the menu is opened.
 */
export function SubscriptionRail({ userId, open, pathname }: { userId: string | null; open: boolean; pathname: string }) {
  const { t, lang } = useLanguage();
  const { menu, failed } = useSubscriptionMenu(userId, open);
  if (!open || !userId || menu?.data.length === 0) return null;
  const s = t.subscriptions;
  const manage = `/${lang}/subscriptions/manage`;

  return (
    <div className="nv-group" data-testid="nav-subscriptions">
      <div className="nv-heading">{s.menuTitle}</div>
      {!menu && !failed && Array.from({ length: 3 }, (_, i) => (
        <div key={i} className="nv nv-sub" aria-hidden="true" data-testid="nav-subscriptions-loading">
          <i className="sk h-6 w-6 shrink-0 !rounded-full" /><i className="sk h-3.5 w-3/5" />
        </div>
      ))}
      {menu?.data.slice(0, MENU_CHANNELS).map((channel) => {
        const name = channelOwnName(channel, lang) || formatHandle(channel.handle) || t.channel.unnamed;
        const href = channelPath(lang, channel);
        return (
          <Link key={channel.id} href={href} className="nv nv-sub" title={name} aria-current={pathname === href ? 'page' : undefined} data-testid="nav-subscription" data-channel-id={channel.id}>
            <SubscribedAvatar avatarUrl={channel.avatarUrl} name={name} size={24} />
            <span className="own-dir nv-sub-name" dir="auto">{name}</span>
            {channel.isLive ? <span className="sub-live">{s.liveBadge}</span>
              : channel.hasNew && <><i className="sub-dot" aria-hidden="true" /><span className="sr-only">{s.hasNewVideos}</span></>}
          </Link>
        );
      })}
      <Link href={manage} className="nv" aria-current={pathname === manage ? 'page' : undefined} data-testid="nav-subscriptions-all">
        <Tv aria-hidden="true" /><span>{s.menuAll}</span>
      </Link>
    </div>
  );
}
