import { notFound } from 'next/navigation';
import { isValidContentId } from '@/lib/embed/params';
import { StudioNoAccess } from '@/components/studio/StudioNoAccess';
import { GoLive } from '@/components/studio/live/GoLive';
import { liveOffers } from '@/lib/studio/nav';
import { requireStudioPage } from '@/lib/studio/server';

export default async function StudioGoLivePage({ params }: { params: Promise<{ locale: string; channelId: string; streamId: string }> }) {
  const { locale, channelId, streamId } = await params;
  if (!isValidContentId(streamId)) notFound();
  const access = await requireStudioPage(channelId, ['content', 'live', streamId]);
  if (!access) return <StudioNoAccess locale={locale} channelId={channelId} />;
  return <GoLive locale={locale} channelId={channelId} streamId={streamId} offers={liveOffers(access.features)} />;
}
