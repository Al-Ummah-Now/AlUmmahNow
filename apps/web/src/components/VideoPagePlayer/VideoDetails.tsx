'use client';

import { useCallback, useRef } from 'react';
import Image from 'next/image';
import Link from '@/components/common/AppLink';
import { VerifiedBadge } from '@/components/VerifiedBadge';
import { useMultiAccount } from '@/hooks/useMultiAccount';
import { removeUnwantedChars } from '@/lib/utility';
import { WatchChannelMeta } from './WatchSubscribe';
import { WatchCredit } from '@/components/collaborations/WatchCredit';
import { creditChannels } from '@/lib/collaborations/credit';
import { useLanguage } from '@/hooks/useLanguage';
import { useViewerTranslation } from '@/hooks/useViewerTranslation';
import type { PlayerOptions } from './interface';
import { avatarInitial } from '@/lib/avatar-initial';

interface VideoDetailsProps {
  title: string;
  channelName: string;
  channelHref?: string | null;
  options: PlayerOptions;
  avatarAlt?: string;
}

/**
 * Title, then one row: channel avatar, the name (linking to the channel) over
 * its subscriber count, and Subscribe. Shared by both reading directions.
 * Videos without a channel id (legacy imports) have no channel to link to or
 * subscribe to, so they show the avatar and name only. A viewer of another
 * language may see a machine translation of the title (admin switch, off by
 * default), labelled, with "Show original".
 */
export function VideoDetails({ title, channelName, channelHref, options, avatarAlt = '' }: VideoDetailsProps) {
  const { user, loading } = useMultiAccount();
  const { t, lang } = useLanguage();
  const viewer = useViewerTranslation(options, lang);
  // Kept across the remount when the account changes, so the count doesn't blank
  const lastCount = useRef<number | undefined>(undefined);
  const rememberCount = useCallback((count: number) => { lastCount.current = count; }, []);
  const name = removeUnwantedChars(channelName);
  // No logo: the channel's first letter, as on its channel page and tiles (never a stock silhouette)
  const avatar = options.channelAvatar
    ? <Image src={options.channelAvatar} alt={avatarAlt} sizes="40px" className="bg-gray-500 object-cover" fill />
    : <span role={avatarAlt ? 'img' : undefined} aria-label={avatarAlt || undefined} data-testid="watch-avatar-letter" className="absolute inset-0 flex items-center justify-center bg-[var(--fanous-color-surface-raised)] text-lg font-semibold text-[var(--fanous-color-text-secondary)]"><span aria-hidden="true">{avatarInitial(name)}</span></span>;
  // The badge stands beside the name, and a name too long for the line is cut before it
  const nameAndBadge = options.channelVerified ? <><span className="min-w-0 truncate">{name}</span><VerifiedBadge className="ms-1" /></> : name;
  const nameClass = `watch-channel-name${options.channelVerified ? ' flex! items-center' : ''}`;
  const nameNode = channelHref
    ? <Link href={channelHref} data-testid="watch-channel-link" className={nameClass}>{nameAndBadge}</Link>
    : <span className={nameClass}>{nameAndBadge}</span>;
  const channels = creditChannels(options, lang);
  return (
    <div className="watch-details">
      <h1 className="watch-title" {...(viewer.showing ? { lang: viewer.translation!.lang, dir: 'auto' } : {})} data-testid="watch-title" data-machine-translation={viewer.showing || undefined}>
        {removeUnwantedChars(viewer.showing ? viewer.translation!.title : title)}
      </h1>
      {viewer.translation && (
        <p className="watch-mt" data-testid="watch-machine-translation">
          {viewer.showing && <span>{t.captions.viewer.translatedTitle}</span>}
          <button type="button" className="watch-mt-toggle" onClick={viewer.toggle} aria-pressed={!viewer.showing} data-testid="watch-translation-toggle">
            {viewer.showing ? t.captions.viewer.showOriginal : t.captions.viewer.showTranslation}
          </button>
        </p>
      )}
      <div className="watch-channel" data-testid="watch-channel">
        {channels.length > 1 ? <WatchCredit channels={channels} kids={options.madeForKids === true} /> : <>
        {channelHref ? <Link href={channelHref} className="watch-avatar" tabIndex={-1} aria-hidden={avatarAlt ? undefined : true}>{avatar}</Link> : <span className="watch-avatar">{avatar}</span>}
        {options.channelId ? (
          <WatchChannelMeta
            key={user?.id ?? 'anonymous'}
            channelId={options.channelId}
            name={nameNode}
            viewerId={user?.id ?? null}
            authLoading={loading}
            ownChannel={!!user?.channels?.some((channel) => channel.id === options.channelId)}
            initialCount={lastCount.current}
            onCount={rememberCount}
          />
        ) : nameNode}
        </>}
      </div>
    </div>
  );
}
