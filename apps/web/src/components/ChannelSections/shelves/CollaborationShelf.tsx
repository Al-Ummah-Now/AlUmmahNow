'use client';

import VideoCard from '@/components/videoCard';
import { leadingImageLoading } from '@/components/VideoThumbnail/leading';
import { newestCollaborations, type SectionContent } from '../sectionData';
import { LiveShelfCard } from './LiveShelf';
import { Shelf } from './Shelf';

/** Videos, Shorts and recordings of other channels in one row, the newest first; each card names its own channel. */
export function CollaborationShelf({ content, channelId, leading = false }: { content: SectionContent; channelId: string; leading?: boolean }) {
  return (
    <Shelf
      items={newestCollaborations(content)}
      getKey={(item) => (item.video ?? item.stream).id}
      renderItem={({ video, stream }, index) =>
        video ? <VideoCard {...video} imageLoading={leadingImageLoading(index, leading)} /> : <LiveShelfCard className="h-full" stream={stream} channelId={channelId} />
      }
    />
  );
}
