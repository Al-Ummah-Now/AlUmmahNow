'use client';

/**
 * Multi-type search results (Story 29.8): video, channel, playlist and
 * community post cards.
 */

import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';
import { playlistDescription, playlistName } from '@/lib/playlists/playlist-names';
import React from 'react';
import Link from '@/components/common/AppLink';
import Image from 'next/image';
import { BadgeCheck, Heart, MessageSquare } from 'lucide-react';
import { formatCountNoun, type Playlist, type SearchPostPayload, type SearchResultItem } from '@al-ummah/shared-types';
import { searchVideoToVideoObject } from '@/lib/search/mappers';
import VideoCard from '@/components/videoCard/index';
import { ChannelTile } from '@/components/ChannelTile';
import { PlaylistCard } from '@/components/PlaylistCard';
import { useLanguage } from '@/hooks/useLanguage';
import { resolveUrl } from '@/lib/utility';
import { RelativeDate } from '@/components/RelativeDate';
import { channelLabel } from '@/lib/channel-name';

import { metaSeparator } from '@/lib/i18n/meta-separator';
import { keepLastWordsTogether } from '@/lib/format/titleWrap';
import { avatarInitial } from '@/lib/avatar-initial';
function PostResultCard({ post }: { post: SearchPostPayload }) {
  const { t, lang } = useLanguage();
  const date = post.createdAt ? new Date(post.createdAt) : null;
  return (
    <Link
      href={`/${lang}/post/${encodeURIComponent(post.id)}`}
      data-testid="post-result-card"
      className="flex h-full flex-col gap-3 rounded-lg bg-white dark:bg-gray-900 p-4 shadow-md hover:shadow-lg transition-shadow focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
    >
      <div className="flex items-center gap-2 min-w-0">
        <div className="relative h-9 w-9 shrink-0 overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700 flex items-center justify-center">
          {post.channelAvatar ? (
            <Image src={resolveUrl(post.channelAvatar)} alt="" fill sizes="36px" className="object-cover" />
          ) : (
            <span className="text-sm font-semibold text-[var(--fanous-color-text-secondary)]" aria-hidden="true" data-testid="post-avatar-letter">
              {avatarInitial(channelLabel(post, lang))}
            </span>
          )}
        </div>
        <div className="min-w-0">
          <p className="flex items-center gap-1 text-sm font-semibold text-gray-900 dark:text-white">
            <span className="own-dir truncate" dir="auto">{channelLabel(post, lang)}</span>
            {post.channelVerified && <BadgeCheck className="h-4 w-4 shrink-0 text-blue-500" aria-label={t.search.verified} />}
          </p>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {t.search.communityPost}
            {date && !Number.isNaN(date.getTime()) && <>{metaSeparator(lang, '·')}<RelativeDate value={date} lang={lang} label="published" /></>}
          </p>
        </div>
      </div>
      <p dir="auto" className="text-sm text-gray-800 dark:text-gray-100 line-clamp-4 whitespace-pre-line text-balance">{keepLastWordsTogether(post.content)}</p>
      {post.imageUrl && (
        <div className="relative aspect-video overflow-hidden rounded-md bg-gray-100 dark:bg-gray-800">
          <Image src={resolveUrl(post.imageUrl)} alt="" fill sizes="(min-width: 768px) 33vw, 100vw" className="object-cover" />
        </div>
      )}
      <div className="mt-auto flex gap-4 text-xs text-gray-500 dark:text-gray-400">
        <span className="inline-flex items-center gap-1"><Heart className="h-3.5 w-3.5" aria-hidden="true" />{formatCountNoun(lang, post.likes, 'like', { compact: true })}</span>
        <span className="inline-flex items-center gap-1"><MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />{formatCountNoun(lang, post.comments, 'comment', { compact: true })}</span>
      </div>
    </Link>
  );
}

export function SearchResultCard({ item }: { item: SearchResultItem }) {
  const { lang } = useLanguage();
  switch (item.type) {
    case 'video':
      return <VideoCard {...searchVideoToVideoObject(item.video, item.channel?.name)} />;
    case 'channel':
      return <ChannelTile channel={{ ...item.channel, nameLocalized: item.channel.nameLocalized, descriptionLocalized: item.channel.descriptionLocalized }} />;
    case 'playlist':
      return (
        <PlaylistCard
          {...({
            id: item.playlist.id,
            // The viewer's language: its own name when the playlist has one, else the base name
            name: playlistName(item.playlist, lang),
            description: playlistDescription(item.playlist, lang) || undefined,
            thumbnailUrl: item.playlist.thumbnailUrl,
            cover: item.playlist.cover,
            videosCount: item.playlist.videosCount,
            channelId: item.playlist.channelId,
            userId: item.playlist.userId ?? '',
            isPublic: true,
            dateCreated: item.playlist.dateCreated ?? '',
            dateModified: item.playlist.dateCreated ?? '',
          } as Playlist)}
        />
      );
    case 'post':
      return <PostResultCard post={item.post} />;
  }
}

/** The channel a result belongs to: results of channels the viewer blocked are left out (wiki AUN-VIEWER-BLOCKS). */
export function resultChannelId(item: SearchResultItem): string | undefined {
  switch (item.type) {
    case 'video':
      return item.video.channelId ?? item.channel?.id;
    case 'channel':
      return item.channel.id;
    case 'playlist':
      return item.playlist.channelId;
    case 'post':
      return item.post.channelId;
  }
}

export function SearchResultList({ results }: { results: SearchResultItem[] }) {
  const { t } = useLanguage();
  const { filter } = useViewerBlocks();
  const shown = filter(results, (item) => ({ channelId: resultChannelId(item) }));
  return (
    <ul aria-label={t.search.resultsLabel} className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {shown.map(item => (
        <li key={`${item.type}-${item.id}`} data-testid="search-result" data-result-type={item.type} data-result-id={item.id}>
          <SearchResultCard item={item} />
        </li>
      ))}
    </ul>
  );
}

export function SearchResultSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4" aria-hidden="true">
      {Array.from({ length: 8 }).map((_, index) => (
        <div key={index} className="animate-pulse">
          <div className="mb-2 aspect-video rounded-lg bg-gray-200 dark:bg-gray-800" />
          <div className="mb-2 h-4 w-3/4 rounded bg-gray-200 dark:bg-gray-800" />
          <div className="h-3 w-1/2 rounded bg-gray-200 dark:bg-gray-800" />
        </div>
      ))}
    </div>
  );
}
