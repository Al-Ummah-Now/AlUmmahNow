'use client';

/**
 * The channels of a video, each with its own Subscribe: a bottom sheet on a phone, a dialog on a wide
 * screen. On a video made for kids the names have no links and no Subscribe.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { Bell } from 'lucide-react';
import { fillTemplate } from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { VerifiedBadge } from '@/components/VerifiedBadge';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';
import { readSubscriptionStatus, useChannelSubscription } from '@/hooks/useChannelSubscription';
import { useLanguage } from '@/hooks/useLanguage';
import { useMultiAccount } from '@/hooks/useMultiAccount';
import { loginRoutePath } from '@/lib/auth/silent-sign-in';
import { channelPath, formatHandle } from '@/lib/channel-url';
import type { CreditChannel } from '@/lib/collaborations/credit';
import { formatSubscribers } from '@/lib/format/videoMeta';
import { logger } from '@/lib/logger-client';
import { ChannelPicture } from './ChannelPicture';
import { collaborationTexts } from './strings';

/** Dialog on a wide screen, bottom sheet on a phone. */
export const SHEET_CLASS = 'grid-cols-[minmax(0,1fr)] max-h-[85dvh] overflow-y-auto max-sm:bottom-0 max-sm:top-auto max-sm:left-0 max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-b-none max-sm:p-4 max-sm:pb-[calc(1.5rem+env(safe-area-inset-bottom))]';

interface RowProps {
  channel: CreditChannel;
  kids: boolean;
  onSubscribed: (id: string, subscribed: boolean) => void;
}

function ChannelRow({ channel, kids, onSubscribed }: RowProps) {
  const { t, lang } = useLanguage();
  const text = collaborationTexts(lang);
  const pathname = usePathname();
  const { user, loading } = useMultiAccount();
  const id = channel.id ?? '';
  const own = !!user?.channels?.some((item) => item.id === id);
  const blocked = useViewerBlocks().isChannelBlocked(id);
  const plain = kids || !id;
  const { isSubscribed, subscriberCount, isChecking, isUpdating, error, toggle } = useChannelSubscription({ channelId: id, enabled: !plain && !blocked, initialSubscriberCount: channel.subscriberCount });
  useEffect(() => {
    if (!isChecking) onSubscribed(id, isSubscribed);
  }, [id, isChecking, isSubscribed, onSubscribed]);

  const name = <><bdi className="line-clamp-2 min-w-0 leading-5 [overflow-wrap:anywhere]" title={channel.name}>{channel.name}</bdi>{channel.isVerified && <VerifiedBadge className="shrink-0" />}</>;
  const details = [channel.handle && <bdi key="handle" dir="ltr" className="max-sm:hidden">{formatHandle(channel.handle)}</bdi>, subscriberCount !== undefined && <span key="count">{formatSubscribers(subscriberCount, lang === 'ar' ? 'ar' : 'en')}</span>].filter(Boolean);
  const action = 'b b-sm min-h-11! shrink-0 max-[359px]:px-3';
  return (
    <li className="flex items-center gap-3 py-2" data-testid="collab-channel" data-channel={id}>
      <ChannelPicture channel={channel} size={44} />
      <div className="min-w-0 flex-1">
        {plain
          ? <p className="flex min-w-0 items-center gap-1 text-[15px] font-semibold text-foreground">{name}</p>
          : <Link href={channelPath(lang, { id, handle: channel.handle })} className="flex min-h-6 min-w-0 items-center gap-1 text-[15px] font-semibold text-foreground hover:text-[var(--fanous-color-link)]">{name}</Link>}
        {!plain && details.length > 0 && <p className="flex flex-wrap gap-x-2 text-[13px] leading-[18px] text-muted-foreground">{details}</p>}
        {error && <p role="alert" className="text-[13px] text-[var(--fanous-color-error-text)]">{error === 'auth' ? t.errors.loginRequired : t.errors.failedToUpdate}</p>}
      </div>
      {plain || blocked ? null : own ? <span className="shrink-0 text-[13px] text-muted-foreground">{text.yourChannel}</span>
        : !loading && !user ? <a href={loginRoutePath(pathname ? `${pathname}${window.location.search}` : `/${lang}`, lang)} className={`${action} b-primary`} aria-label={fillTemplate(lang, text.subscribeTo, { channel: channel.name })}>{t.channel.subscribe}</a>
          : (
            <button type="button" onClick={() => void toggle()} disabled={loading || isChecking || isUpdating} aria-pressed={isSubscribed} data-testid="collab-subscribe"
              aria-label={fillTemplate(lang, isSubscribed ? text.subscribedTo : text.subscribeTo, { channel: channel.name })} className={`${action} ${isSubscribed ? 'b-secondary' : 'b-primary'}`}>
              {isSubscribed && <Bell aria-hidden="true" className="max-[359px]:hidden" />}
              {isSubscribed ? t.channel.subscribed : t.channel.subscribe}
            </button>
          )}
    </li>
  );
}

interface ChannelsSheetProps {
  channels: readonly CreditChannel[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Made for kids: names only */
  kids?: boolean;
  onSubscribed: (id: string, subscribed: boolean) => void;
}

export function ChannelsSheet({ channels, open, onOpenChange, kids = false, onSubscribed }: ChannelsSheetProps) {
  const { lang } = useLanguage();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={SHEET_CLASS} aria-describedby={undefined} data-testid="collab-sheet">
        <DialogTitle className="pe-10">{collaborationTexts(lang).sheetTitle}</DialogTitle>
        <ul className="-my-1 divide-y divide-border">
          {channels.map((channel, index) => <ChannelRow key={channel.id ?? index} channel={channel} kids={kids} onSubscribed={onSubscribed} />)}
        </ul>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Whether the viewer subscribes to every channel of the video, for the page's one button. One or some is not
 * enough. Channels without a Subscribe of their own don't count: the viewer's own ones and those they blocked;
 * `any` is false when no other is left. The video's answer says it for the collaborators, not for the owner, and
 * only for the account it was read with: the rest is asked here, and the open sheet reports its changes.
 */
export function useSubscribedChannels(channels: readonly CreditChannel[], enabled: boolean) {
  const { user } = useMultiAccount();
  const { isChannelBlocked } = useViewerBlocks();
  const viewer = user?.id;
  const readAs = useRef(viewer);
  readAs.current ??= viewer;
  const [known, setKnown] = useState<Record<string, boolean>>({});
  const set = useCallback((id: string, subscribed: boolean) => {
    const key = `${viewer} ${id}`;
    setKnown((now) => (now[key] === subscribed ? now : { ...now, [key]: subscribed }));
  }, [viewer]);

  const others = channels.filter(({ id }) => id && !isChannelBlocked(id) && !user?.channels?.some((item) => item.id === id));
  const state = (channel: CreditChannel) => known[`${viewer} ${channel.id}`] ?? (readAs.current === viewer ? channel.isSubscribed : undefined);
  const missing = enabled && viewer ? others.filter((channel) => state(channel) === undefined).map((channel) => channel.id).join(' ') : '';
  useEffect(() => {
    if (!missing) return undefined;
    let left = false;
    // A late answer never undoes what the viewer pressed meanwhile
    for (const id of missing.split(' ')) {
      readSubscriptionStatus(id).then((status) => { if (!left && status) setKnown((now) => ({ [`${viewer} ${id}`]: status.isSubscribed, ...now })); }, (error) => logger.warn('[ChannelsSheet] Subscription status not read', { channelId: id, error }));
    }
    return () => { left = true; };
  }, [missing, viewer]);
  return { any: others.length > 0, all: !!viewer && others.length > 0 && others.every((channel) => state(channel) === true), set };
}
