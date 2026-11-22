'use client';

import { VerifiedBadge } from '@/components/VerifiedBadge';
import { Channel, type ChannelRole } from '@al-ummah/shared-types';
import Image from 'next/image';
import { useMultiAccount } from '@/hooks/useMultiAccount';
import { useChannelSubscription } from '@/hooks/useChannelSubscription';
import { cn } from '@/lib/utils';
import { logger } from '@/lib/logger-client';
import { getTranslations } from '@/lib/i18n';
import { ChannelBellMenu } from '@/components/notifications/ChannelBellMenu';
import { ChannelOwnerActions } from '@/components/Channel/ChannelOwnerActions';
import { ShareLinkButton } from '@/components/share/ShareLinkButton';
import ReportContentButton from '@/components/moderation/ReportContentButton';
import { formatHandle } from '@/lib/channel-url';
import { channelOwnName } from '@/lib/channel-name';
import { avatarInitial } from '@/lib/avatar-initial';
import { loginRoutePath } from '@/lib/auth/silent-sign-in';
import { formatVideoCount } from '@/lib/format/videoMeta';
import { formatSubscribers } from '@/lib/format/videoMeta';

import { MetaSep } from '@/components/ui/MetaSep';
import { clip } from '@/lib/format/clip';
interface ChannelHeaderProps {
  channel: Channel;
  locale: string;
  isOwner?: boolean;
}

export function ChannelHeader({ channel, locale, isOwner = false }: ChannelHeaderProps) {
  // While the session loads `user` is still null: treat that as "checking", not anonymous
  const { user, loading: authLoading } = useMultiAccount();
  // Server-side ownership plus a client fallback (e.g. right after switching accounts)
  const owner = isOwner || (!!user && user.id === channel.userId);
  // Manage buttons follow the viewer's channel role (owner, or a role they hold)
  const manageRole: ChannelRole | undefined = owner ? 'owner' : user?.channels?.find((c) => c.id === channel.id)?.role;
  const t = getTranslations(locale as 'en' | 'ar');
  // Names are not guaranteed (a stored channel can lack one): fall back to the handle, then a label
  const ownName = channelOwnName(channel, locale);
  const handleLabel = formatHandle(channel.handle);
  const displayName = ownName || handleLabel || t.channel.unnamed;
  const initial = avatarInitial(ownName, channel.handle);
  const displayDescription = channel.descriptionLocalized?.[locale] || channel.description;

  const {
    isSubscribed,
    subscriberCount,
    isChecking: checkingSubscription,
    isUpdating: isLoading,
    error: subscriptionError,
    toggle,
  } = useChannelSubscription({
    channelId: channel.id,
    enabled: !!user && !owner,
    initialSubscriberCount: channel.subscribersCount,
  });

  const handleSubscribe = async () => {
    if (!user) {
      logger.warn('[ChannelHeader] Subscribe clicked but user not logged in');
      window.location.href = loginRoutePath(window.location.pathname, locale);
      return;
    }
    const ok = await toggle();
    logger.debug('[ChannelHeader] Subscription toggle finished', { channelId: channel.id, ok });
  };

  return (
    <div className="bg-white dark:bg-gray-900 border-b border-gray-200 dark:border-gray-800" data-testid="channel-header" dir="ltr">
      {/* Channel Cover/Banner */}
      {channel.coverUrl && (
        <div className="relative w-full h-48 md:h-64 lg:h-80 bg-gray-200 dark:bg-gray-800">
          <Image
            src={channel.coverUrl}
            alt={`${displayName} cover`}
            fill
            className="object-cover"
            priority
          />
        </div>
      )}

      {/* Channel Info */}
      <div className="container mx-auto px-4 py-6">
        <div className="flex gap-6 items-start">
          {/* Channel Avatar */}
          <div className="relative w-20 h-20 md:w-32 md:h-32 aspect-square rounded-full overflow-hidden bg-gray-300 dark:bg-gray-700 flex-shrink-0" data-testid="channel-header-avatar">
            {channel.avatarUrl ? (
              <Image
                src={channel.avatarUrl}
                alt={`${displayName} avatar`}
                fill
                sizes="(min-width: 768px) 128px, 80px"
                className="object-cover"
              />
            ) : (
              <div className="w-full h-full flex items-center justify-center text-3xl md:text-5xl font-bold text-gray-600 dark:text-gray-300">
                {initial}
              </div>
            )}
          </div>

          {/* Channel Details */}
          <div className="flex-1 min-w-0">
            {/* Subscribe moves under the name when both don't fit on one line, so the name has the
                whole width: it wraps between words, up to two lines and then an ellipsis; only a single
                word longer than the line breaks inside (#1669 audit) */}
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 mb-2">
              <div className="flex items-center gap-2 min-w-0">
                <h1 className="text-2xl md:text-3xl font-bold text-gray-900 dark:text-white line-clamp-2 break-normal [overflow-wrap:break-word]">
                  {/* A handle title keeps its "@" in front in Arabic, like the handle line */}
                  {!ownName && handleLabel ? <span dir="ltr">{handleLabel}</span> : displayName}
                </h1>
                {channel.isVerified && <VerifiedBadge size="md" />}
              </div>

              {/* Subscribe Button (+ per-channel bell while subscribed) - Only show if not owner */}
              {!owner && (
                <div className="flex items-center gap-2 flex-shrink-0">
                {user && isSubscribed && !isLoading && <ChannelBellMenu channelId={channel.id} />}
                <button
                  onClick={handleSubscribe}
                  data-testid="channel-subscribe-button"
                  aria-pressed={isSubscribed}
                  disabled={authLoading || isLoading || checkingSubscription}
                  className={cn(
                    'px-4 py-1.5 text-sm font-semibold rounded-lg transition-all shadow-md hover:shadow-lg flex-shrink-0',
                    'focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-brand',
                    isSubscribed
                      ? 'bg-gray-200 hover:bg-gray-300 text-gray-900 dark:bg-gray-700 dark:hover:bg-gray-600 dark:text-white'
                      : 'bg-gradient-to-r from-brand to-brand hover:from-brand hover:to-brand text-gray-900',
                    (authLoading || isLoading || checkingSubscription) && 'opacity-50 cursor-not-allowed'
                  )}
                >
                  {authLoading || isLoading || checkingSubscription ? (
                    <span className="flex items-center gap-2">
                      <svg className="animate-spin h-3 w-3" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                      </svg>
                      {t.common.loading}
                    </span>
                  ) : (
                    <>
                      {isSubscribed ? t.channel.subscribed : t.channel.subscribe}
                    </>
                  )}
                </button>
                </div>
              )}
            </div>

            {/* Without a name the title already is the handle */}
            {channel.handle && ownName && (
              <p className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-1" dir="ltr" data-testid="channel-handle">
                {formatHandle(channel.handle)}
              </p>
            )}

            <div className="flex flex-wrap gap-2 text-sm text-gray-600 dark:text-gray-400 mb-3">
              {subscriberCount !== undefined && (
                <span data-testid="channel-subscriber-count">
                  {formatSubscribers(subscriberCount, 'en')}
                </span>
              )}
              {channel.videosCount !== undefined && channel.videosCount > 0 && (
                <>
                  {subscriberCount !== undefined && <MetaSep lang={locale} gap="0.5rem" />}
                  <span>
                    {formatVideoCount(channel.videosCount, locale)}
                  </span>
                </>
              )}
            </div>

            {/* Share & Report: short link + signed-in channel reporting */}
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <ShareLinkButton
                target={channel.handle ? { kind: 'handle', handle: channel.handle } : { kind: 'channel', id: channel.id }}
                fallbackPath={`/${locale}/channels/${encodeURIComponent(channel.id)}`}
                title={displayName}
                className="px-3 py-1"
                testId="channel-share"
              />
              {user && !owner && (
                <ReportContentButton
                  contentType="channel"
                  contentId={channel.id}
                  contentTitle={displayName}
                />
              )}
            </div>

            {subscriptionError && (
              <p className="text-sm text-red-600 dark:text-red-400 mb-2" role="alert">
                {subscriptionError === 'auth'
                  ? t.errors.loginRequired
                  : t.errors.failedToUpdate}
              </p>
            )}

            {displayDescription && (
              <p className="text-sm text-gray-700 dark:text-gray-300 mb-4 [text-wrap:pretty]" dir="auto" title={displayDescription}>
                {clip(displayDescription, 160)}
              </p>
            )}

            {manageRole && (
              <ChannelOwnerActions
                channel={{ id: channel.id, name: channel.name, nameLocalized: channel.nameLocalized, isMain: channel.isMain }}
                role={manageRole}
                className="mt-2"
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

