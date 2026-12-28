import type { ApiLiveStream } from '@/components/ChannelSections/sectionData';

/** How often an open page asks who is live: a start or an end shows within this time */
export const ON_AIR_POLL_MS = 30_000;

/** What a row of live streams asks for. Without `subscribed` it is read as a visitor, whoever is signed in. */
export interface OnAirQuery {
  /** Search text (as GET /api/search matches it) */
  q?: string;
  channelId?: string;
  /** Of the channels the signed-in member is subscribed to */
  subscribed?: boolean;
  limit?: number;
}

/** A stream on air as the rows need it: the API's answer has much more, and Home puts it in its HTML */
export type OnAirStream = Pick<ApiLiveStream, 'id' | 'title' | 'titleLocalized' | 'channelId' | 'channelName' | 'channelNameLocalized' | 'collaborators' | 'thumbnailUrl' | 'status' | 'kind' | 'eventType' | 'actualStartTime' | 'currentViewers'>;

export function onAirPath({ q, channelId, subscribed, limit = 12 }: OnAirQuery): string {
  const params = new URLSearchParams({ status: 'live', limit: String(limit) });
  if (q) params.set('q', q);
  if (channelId) params.set('channelId', channelId);
  if (subscribed) params.set('subscribed', 'true');
  return `/api/live-streams?${params}`;
}

/** The streams of an answer; null when it is not one. */
export function parseOnAir(body: unknown): OnAirStream[] | null {
  const data = (body as { result?: { data?: (ApiLiveStream & { isPrivate?: boolean })[] } } | null)?.result?.data;
  if (!Array.isArray(data)) return null;
  return data
    .filter((s) => s.status === 'live' && !s.isPrivate)
    .map(({ id, title, titleLocalized, channelId, channelName, channelNameLocalized, collaborators, thumbnailUrl, status, kind, eventType, actualStartTime, currentViewers }) => ({
      id, title, titleLocalized, channelId, channelName, channelNameLocalized, ...(collaborators ? { collaborators } : {}), thumbnailUrl, status, kind, eventType, actualStartTime, currentViewers,
    }));
}
