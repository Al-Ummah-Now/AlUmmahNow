'use client';

import React from 'react';
import { VideoObject } from '@al-ummah/shared-types';
import VideoCard from '@/components/videoCard';
import { useLanguage } from '@/hooks/useLanguage';
import { leadingImageLoading } from '@/components/VideoThumbnail/leading';

interface VideoGridProps {
  videos: VideoObject[];
  loading?: boolean;
  emptyMessage?: string;
  columns?: {
    mobile?: number;
    tablet?: number;
    desktop?: number;
  };
  /** The grid leads the page: its first thumbnails load at once (leadingImageLoading) */
  leading?: boolean;
  /** A channel's Shorts: tall cards in the theme's own columns ([data-shorts-grid]), two on a phone; `columns` is not used */
  tall?: boolean;
  /** With `tall`: the channel whose Shorts these are */
  within?: string;
}

export function VideoGrid({
  videos,
  loading = false,
  emptyMessage,
  leading = false,
  tall = false,
  within,
  columns = {
    mobile: 1,
    tablet: 2,
    desktop: 3,
  },
}: VideoGridProps) {
  const { t, isRTL } = useLanguage();

  // Grid column classes based on breakpoints
  const gridClasses = tall ? '' : [
    'grid',
    'gap-4',
    `grid-cols-${columns.mobile}`,
    `sm:grid-cols-${columns.tablet}`,
    `lg:grid-cols-${columns.desktop}`,
  ].join(' ');

  if (loading) {
    return (
      <div className={gridClasses} data-shorts-grid={tall || undefined}>
        {[1, 2, 3, 4, 5, 6].map((i) => (
          tall ? <TallSkeleton key={i} /> : <VideoSkeleton key={i} />
        ))}
      </div>
    );
  }

  if (videos.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12 px-4">
        <svg
          className="w-16 h-16 mb-4 text-gray-400 dark:text-gray-600"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z"
          />
        </svg>
        <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-2">
          {emptyMessage || t.video.noVideosAvailable}
        </h3>
      </div>
    );
  }

  return (
    <div data-testid="video-grid" className={gridClasses} data-shorts-grid={tall || undefined} dir={isRTL ? 'rtl' : 'ltr'}>
      {videos.map((video, index) => (
        <VideoCard key={video.id} {...video} tall={tall} within={within} imageLoading={leadingImageLoading(index, leading)} />
      ))}
    </div>
  );
}

function VideoSkeleton() {
  return (
    <div className="animate-pulse space-y-2">
      <div className="aspect-video bg-gray-200 dark:bg-gray-700 rounded-lg" />
      <div className="space-y-2 p-2">
        <div className="h-4 bg-gray-200 dark:bg-gray-700 rounded w-3/4" />
        <div className="h-3 bg-gray-200 dark:bg-gray-700 rounded w-1/2" />
        <div className="h-3 bg-gray-200 dark:bg-gray-700 rounded w-2/3" />
      </div>
    </div>
  );
}

/** A tall card with its text still to come: the card's own frame, so nothing moves when it does */
export function TallSkeleton() {
  return (
    <div className="video-card" data-testid="video-skeleton">
      <div className="sk aspect-[9/16]" />
      <div className="p-4">
        <div className="video-card-title-room space-y-2 pt-1">
          <div className="sk h-3 w-11/12" />
          <div className="sk h-3 w-3/5" />
        </div>
        <div className="flex h-5 items-center"><div className="sk h-2.5 w-2/5" /></div>
      </div>
    </div>
  );
}
