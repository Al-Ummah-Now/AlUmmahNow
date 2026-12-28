'use client';

import { useRouter } from 'next/navigation';
import { LiveStreamCard } from '@/components/live-streaming/LiveStreamCard';
import { LiveStreamCardRTL } from '@/components/live-streaming/LiveStreamCard/rtl';
import { useLanguage } from '@/hooks/useLanguage';
import { Shelf } from './Shelf';
import { toLiveStreamCardModel, type ApiLiveStream } from '../sectionData';

/** One stream, its title and channel in the page's language; one of another channel than the page's shows its name. */
export function LiveShelfCard({ stream, channelId, className }: { stream: ApiLiveStream; channelId?: string; className?: string }) {
  const { locale, isRTL } = useLanguage();
  const router = useRouter();
  const Card = isRTL ? LiveStreamCardRTL : LiveStreamCard;
  return <Card className={className} stream={toLiveStreamCardModel(stream, '', locale)} showChannel={!!stream.collaborators?.length || (!!channelId && stream.channelId !== channelId)} onPlay={() => router.push(`/${locale}/live/${encodeURIComponent(stream.id)}`)} />;
}

/** Live, scheduled or past streams; the server already ordered them. */
export function LiveShelf({ streams, channelId }: { streams: ApiLiveStream[]; channelId?: string }) {
  return <Shelf items={streams} getKey={(stream) => stream.id} renderItem={(stream) => <LiveShelfCard stream={stream} channelId={channelId} />} />;
}
