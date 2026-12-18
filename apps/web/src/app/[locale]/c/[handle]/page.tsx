import { notFound, permanentRedirect } from 'next/navigation';
import { decodeHandleSegment, loadChannelByHandle } from '@/lib/channel-loaders';
import { ChannelTabContent } from '@/components/ChannelTabs/ChannelTabContent';
import { loadChannelFirstTab } from '@/lib/channels/first-tab';
import { channelRedirectTarget } from '@/lib/channel-url';
import { homeLayoutFor } from '@/lib/channel-design/home-layout';

interface ChannelHandlePageProps {
  params: Promise<{
    locale: string;
    handle: string;
  }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

/** Same content as /[locale]/channels/[id], resolved from the @handle (its first tab data read here too). */
export default async function ChannelHandlePage({ params, searchParams }: ChannelHandlePageProps) {
  const [{ locale, handle }, query] = await Promise.all([params, searchParams ?? Promise.resolve({} as Record<string, string | string[] | undefined>)]);
  const requested = decodeHandleSegment(handle);
  if (!requested) notFound();
  const channel = await loadChannelByHandle(requested);
  if (!channel) {
    notFound();
  }
  // An old handle (handle history): 301 to the channel's current @handle
  const moved = channelRedirectTarget(locale, channel, requested, query);
  if (moved) permanentRedirect(moved);
  const [first, homeLayout] = await Promise.all([
    loadChannelFirstTab(channel.id, typeof query.tab === 'string' ? query.tab : undefined),
    homeLayoutFor(channel, locale),
  ]);

  return <ChannelTabContent channelId={channel.id} defaultTab={first.defaultTab} initial={first.initial} homeLayout={homeLayout} />;
}
