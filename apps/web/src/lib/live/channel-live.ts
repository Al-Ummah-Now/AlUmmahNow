import type { VideoObject } from '@al-ummah/shared-types';
import type { ApiLiveStream, PopulatedChannelSection } from '@/components/ChannelSections/sectionData';

/** An item of GET /api/channels/{id}/live: a video's fields, and `liveStream`, its live state */
export type ChannelLiveItem = VideoObject & {
  liveStream?: Pick<ApiLiveStream, 'kind' | 'eventType' | 'scheduledStartTime' | 'actualStartTime' | 'actualEndTime' | 'currentViewers'> & {
    status: 'scheduled' | 'live' | 'ended';
    /** Only its team is given these: made and not started (without a time, or past it), ended without a recording */
    notStarted?: boolean;
    noRecording?: boolean;
  };
};

/** A channel's stream as the live cards read it, with what only its team is given */
export type ChannelLiveStream = ApiLiveStream;

export function toChannelLiveStream(item: ChannelLiveItem): ChannelLiveStream {
  const live = item.liveStream;
  return {
    id: item.id,
    title: item.title,
    titleLocalized: item.titleLocalized as ChannelLiveStream['titleLocalized'],
    channelId: item.channelId ?? '',
    channelName: item.channelName,
    ...(item.channelNameLocalized ? { channelNameLocalized: item.channelNameLocalized as Record<string, string> } : {}),
    ...(item.collaborators ? { collaborators: item.collaborators } : {}),
    thumbnailUrl: item.thumbnailUrl || undefined,
    duration: item.duration,
    isPrivate: item.isPublic === false,
    status: live?.status ?? 'ended',
    kind: live?.kind,
    eventType: live?.eventType ?? null,
    scheduledStartTime: live?.scheduledStartTime,
    actualStartTime: live?.actualStartTime,
    actualEndTime: live?.actualEndTime,
    currentViewers: live?.currentViewers,
    ...(live?.notStarted ? { notStarted: true } : {}),
    ...(live?.noRecording ? { noRecording: true } : {}),
  };
}

/** With the title in the page's language, when the stream has one */
export function inLanguage(stream: ChannelLiveStream, locale: string): ChannelLiveStream {
  return { ...stream, title: stream.titleLocalized?.[locale] || stream.title };
}

/**
 * The sections without the streams the live-now card shows, and without those that are over: sections
 * may be a minute old (edge cache), `live` is not. A live section left with nothing goes. While `live`
 * is unknown the sections stay as they came.
 */
export function withoutLiveNow(sections: PopulatedChannelSection[], live: ChannelLiveStream[] | undefined): PopulatedChannelSection[] {
  if (!live) return sections;
  const onAir = new Set(live.map((s) => s.id));
  return sections.flatMap((section) => {
    const streams = section.type === 'live_streams' ? section.populatedContent?.streams : undefined;
    if (!streams?.length) return [section];
    const left = streams.filter((s) => s.status !== 'live' && !onAir.has(s.id));
    if (left.length === streams.length) return [section];
    return left.length ? [{ ...section, populatedContent: { ...section.populatedContent, streams: left } }] : [];
  });
}
