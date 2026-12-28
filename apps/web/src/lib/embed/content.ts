/**
 * Anonymous content loading for embeds, oEmbed and share metadata (server only).
 *
 * Every call goes to the videos API WITHOUT credentials (no Authorization, no
 * cookies), so the API answers only for public, published content: private,
 * scheduled, deleted and moderation-hidden items are 404 for anonymous callers.
 * Embeds never act as the viewer, even when the browser sent a session cookie
 * (same-site hosts such as www.alummahnow.net).
 */

import { normalizeImageUrl } from '@/lib/image-url';
import { cache } from 'react';
import { logger } from '@/lib/logger-server';
import { playbackSourcesOf } from '@/lib/video/delivery';
import { getLocalizedValue, isVideoOpenToAnyone, type ChannelDesignSummary, type PublicChannelDesign, type VideoCollaborator } from '@al-ummah/shared-types';
import { channelCardColour } from '@/lib/channel-design/card-colour';
import { shareImagePath } from './share-image';
import { audioTracksOf } from '@/lib/video/audio-tracks';

export interface EmbedVideo {
  id: string;
  title: string;
  titleLocalized?: Record<string, string>;
  description?: string;
  descriptionLocalized?: Record<string, string>;
  playUrl: string;
  /**
   * Poster for pages, meta tags and embeds: the stable same-origin share image
   * (/thumb/<id>.jpg, lib/embed/share-image.ts), never a signed CDN URL
   */
  poster?: string;
  /** The current thumbnail at its (signed, expiring) source: only the /thumb route fetches it */
  thumbnailSource?: string;
  duration?: number;
  channelId?: string | null;
  channelName?: string;
  /** The channel's name per language (lib/channel-name.ts) */
  channelNameLocalized?: Record<string, string>;
  channelHandle?: string | null;
  /** Other channels named on the video (AUN-958) */
  collaborators?: VideoCollaborator[];
  /** The API's flag: the video has chapters */
  hasChapters?: boolean;
  /** Which source the API chose for playUrl (a label; the player only plays playUrl) */
  delivery?: { source: 'bunny' | 'r2' };
  /** Every playable source, signed, in the API's order */
  sources?: import('@al-ummah/shared-types').PlaybackSourceView[];
  /** Encoded size (the player box and the declared card / oEmbed sizes follow its ratio) */
  width?: number;
  height?: number;
  isShort?: boolean;
  /** Unlisted (D-SEO-5): playable by link, shared with a card, but never indexed */
  isUnlisted?: boolean;
  /** When it was first public (an imported video's YouTube date, else publishedAt, else dateCreated): search engines' uploadDate */
  uploadDate?: string;
  views?: number;
  isLive?: boolean;
  /** Inside a playlist: the item's place in the stored list (the watch URL's `index`) */
  listIndex?: number;
  /**
   * Stable public MP4 (480p) for search engines' VideoObject (D-SEO-11). The API names it only for
   * public R2 videos; never set for unlisted or private ones.
   */
  contentUrl?: string;
  /** Audio tracks of the package (wiki AUN-MULTI-AUDIO): the audio menu's names, the first track, SEO inLanguage */
  audioTracks?: import('@al-ummah/shared-types').AudioTrackView[];
}

export interface EmbedPlaylist {
  id: string;
  title: string;
  /** Per-language names ('en', 'ar'); show with playlistName (lib/playlists/playlist-names.ts) */
  titleLocalized?: Record<string, string>;
  channelName?: string;
  videos: EmbedVideo[];
}

interface ApiVideo {
  collaborators?: VideoCollaborator[];
  /** Imported from YouTube (wiki AUN-YT-IMPORT): its true first publish date is the YouTube one */
  importedFrom?: { publishedAt?: string | null } | null;
  id?: string;
  title?: string;
  titleLocalized?: Record<string, string>;
  description?: string;
  descriptionLocalized?: Record<string, string>;
  playUrl?: string;
  thumbnailUrl?: string;
  duration?: number | string;
  channelId?: string | null;
  channelName?: string;
  channelNameLocalized?: Record<string, string>;
  channelHandle?: string | null;
  isPublic?: boolean;
  isUnlisted?: boolean;
  publishedAt?: string;
  dateCreated?: string;
  views?: number;
  isLive?: boolean;
  audioTracks?: unknown;
  isDeleted?: boolean;
  isHidden?: boolean;
  uploadStatus?: string;
  isDraft?: boolean;
  scheduledPublishStatus?: string;
  hasChapters?: boolean;
  delivery?: { source?: string };
  sources?: unknown;
  width?: number;
  height?: number;
  isShort?: boolean;
  contentUrl?: string;
}

function apiBase(): string {
  return (process.env.API_URL || process.env.NEXT_PUBLIC_API_URL || '').replace(/\/+$/, '');
}

/**
 * The thumbnail's current source: the API's thumbnailUrl (the chosen
 * source's, custom thumbnails included, freshly signed per response), else
 * Bunny's thumbnail next to the HLS playlist. Signed URLs expire: this is
 * fetched by the /thumb route and never put in a page.
 */
export function posterFor(playUrl: string | undefined, thumbnailUrl: string | undefined): string | undefined {
  if (thumbnailUrl) return /^https?:\/\//.test(thumbnailUrl) ? thumbnailUrl : `https://${thumbnailUrl}`;
  if (playUrl && /\/playlist\.m3u8$/.test(playUrl)) return playUrl.replace(/playlist\.m3u8$/, 'thumbnail.jpg');
  return undefined;
}

/**
 * Map an API video to an embeddable one, or null when it must not play:
 * not public, removed, or nothing to play yet. The API already hides
 * non-public videos from anonymous callers; this is defence in depth.
 */
const positiveSize = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0;

export { videoAspect } from './aspect';

/** When the video was first public: an imported video's YouTube publish date, else ours. */
export function firstPublished(video: Pick<ApiVideo, 'importedFrom' | 'publishedAt' | 'dateCreated'>): string | undefined {
  return video.importedFrom?.publishedAt || video.publishedAt || video.dateCreated || undefined;
}

export function toEmbedVideo(video: ApiVideo | null | undefined): EmbedVideo | null {
  if (!video || !video.id || !video.playUrl) return null;
  // The shared rule (shared-types video-visibility.ts, #1241): public or unlisted (D-SEO-5),
  // released, ready and not removed. Private, draft, scheduled and processing videos never play here.
  if (!isVideoOpenToAnyone(video)) return null;
  const duration = Number(video.duration);
  const thumbnailSource = posterFor(video.playUrl, video.thumbnailUrl);
  const sources = playbackSourcesOf(video.sources);
  return {
    id: video.id,
    title: video.title || '',
    titleLocalized: video.titleLocalized,
    description: video.description,
    descriptionLocalized: video.descriptionLocalized,
    playUrl: video.playUrl,
    poster: thumbnailSource ? shareImagePath(video.id) : undefined,
    thumbnailSource,
    duration: Number.isFinite(duration) && duration > 0 ? duration : undefined,
    channelId: video.channelId ?? null,
    channelName: video.channelName,
    ...(video.channelNameLocalized ? { channelNameLocalized: video.channelNameLocalized } : {}),
    channelHandle: video.channelHandle ?? null,
    ...(video.collaborators?.length ? { collaborators: video.collaborators } : {}),
    hasChapters: video.hasChapters === true || undefined,
    ...(positiveSize(video.width) && positiveSize(video.height) ? { width: Number(video.width), height: Number(video.height) } : {}),
    ...(video.isShort === true ? { isShort: true } : {}),
    ...(video.isPublic === false && video.isUnlisted === true ? { isUnlisted: true } : {}),
    ...(firstPublished(video) ? { uploadDate: firstPublished(video) } : {}),
    ...(typeof video.views === 'number' && video.views >= 0 ? { views: video.views } : {}),
    ...(video.isLive === true ? { isLive: true } : {}),
    ...(video.delivery?.source === 'r2' || video.delivery?.source === 'bunny' ? { delivery: { source: video.delivery.source } } : {}),
    ...(sources.length ? { sources } : {}),
    ...(video.isPublic !== false && isPublicMp4Url(video.contentUrl) ? { contentUrl: video.contentUrl } : {}),
    ...(audioTracksOf(video.audioTracks).length ? { audioTracks: audioTracksOf(video.audioTracks) } : {}),
  };
}

/**
 * An absolute, unsigned https URL to the public R2 progressive MP4 (`/pub/.../*.mp4`).
 * Never accepts signed/expiring URLs (query strings, `/priv/`, Bunny tokens) or HTML pages,
 * because crawlers cache VideoObject.contentUrl and twitter:player:stream.
 */
export function isPublicMp4Url(url: unknown): url is string {
  if (typeof url !== 'string' || !url || /\s/.test(url)) return false;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return false;
    return /^\/pub\/(?:[^/]+\/)+[^/]+\.mp4$/i.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * An anonymous API answer: `status` is the HTTP status, or null when the API
 * could not be reached (or API_URL is missing); `data` only on a 2xx.
 */
export interface AnonymousResult<T> {
  status: number | null;
  data: T | null;
}

async function anonymousGetResult<T>(path: string): Promise<AnonymousResult<T>> {
  const base = apiBase();
  if (!base) {
    logger.error('[embed] API_URL is not configured');
    return { status: null, data: null };
  }
  try {
    const response = await fetch(`${base}${path}`, {
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      // Signed playback URLs expire: never serve a cached copy
      cache: 'no-store',
    });
    if (response.status === 404) return { status: 404, data: null };
    if (!response.ok) {
      logger.warn('[embed] API request failed', { path, status: response.status });
      return { status: response.status, data: null };
    }
    return { status: response.status, data: (await response.json()) as T };
  } catch (error) {
    logger.error('[embed] API request error', { path, error: error instanceof Error ? error.message : String(error) });
    return { status: null, data: null };
  }
}

async function anonymousGet<T>(path: string): Promise<T | null> {
  return (await anonymousGetResult<T>(path)).data;
}

/** Per-request memoised raw answer for a video: the watch page's status code comes from it. */
export const loadPublicVideoResult = cache((videoId: string): Promise<AnonymousResult<unknown>> =>
  anonymousGetResult<unknown>(`/api/videos/${encodeURIComponent(videoId)}`));

/** Per-request memoised raw answer for a playlist (the playlist page's status code). */
export const loadPublicPlaylistResult = cache((playlistId: string): Promise<AnonymousResult<unknown>> =>
  anonymousGetResult<unknown>(`/api/playlists/${encodeURIComponent(playlistId)}`));

/** The public facts of a live stream a link preview needs (wiki AUN-SOCIAL: the live page's share card). */
export interface PublicLiveStream {
  id: string;
  title: string;
  channelId: string | null;
  status: string | null;
  /** Other channels named on the recording (AUN-958) */
  collaborators?: VideoCollaborator[];
}

/**
 * A live stream as anyone sees it (GET /api/live-streams/:id, anonymous: private, test and cancelled
 * streams are 404 there), per request memoised; null when it is not public or the API does not answer.
 */
export const loadPublicLiveStream = cache(async (streamId: string): Promise<PublicLiveStream | null> => {
  const data = await anonymousGet<{ result?: { stream?: Record<string, unknown> } }>(`/api/live-streams/${encodeURIComponent(streamId)}`);
  const stream = data?.result?.stream;
  if (!stream || typeof stream.id !== 'string') return null;
  return {
    id: stream.id,
    title: typeof stream.title === 'string' ? stream.title : '',
    channelId: typeof stream.channelId === 'string' && stream.channelId ? stream.channelId : null,
    status: typeof stream.status === 'string' ? stream.status : null,
    ...(Array.isArray(stream.collaborators) && stream.collaborators.length ? { collaborators: stream.collaborators as VideoCollaborator[] } : {}),
  };
});

/** Per-request memoised: metadata and page share one API call. */
export const loadPublicVideo = cache(async (videoId: string): Promise<EmbedVideo | null> =>
  toEmbedVideo((await loadPublicVideoResult(videoId)).data as ApiVideo | null));

/** A chapter as search engines need it (the API's GET /api/videos/:id/chapters, public videos only) */
export interface PublicChapter {
  startTime: number;
  endTime?: number;
  title: string;
  titleLocalized?: { en?: string; ar?: string };
}

/**
 * Chapters of a public video for its VideoObject's Clip parts (wiki AUN-SEO phase 5), anonymous like
 * every call here; [] when it has none or the API does not answer (the page renders without them).
 */
export const loadPublicChapters = cache(async (videoId: string): Promise<PublicChapter[]> => {
  const data = await anonymousGet<{ chapters?: { chapters?: unknown }; result?: { chapters?: unknown } }>(
    `/api/videos/${encodeURIComponent(videoId)}/chapters`,
  );
  const list = data?.chapters?.chapters ?? data?.result?.chapters;
  if (!Array.isArray(list)) return [];
  return list.flatMap((c): PublicChapter[] => {
    const ch = c as Partial<PublicChapter> | null;
    if (!ch || typeof ch.startTime !== 'number' || !Number.isFinite(ch.startTime) || typeof ch.title !== 'string') return [];
    return [{
      startTime: ch.startTime,
      endTime: typeof ch.endTime === 'number' && Number.isFinite(ch.endTime) ? ch.endTime : undefined,
      title: ch.title,
      titleLocalized: ch.titleLocalized && typeof ch.titleLocalized === 'object' ? ch.titleLocalized : undefined,
    }];
  });
});

interface ApiPlaylist {
  id?: string;
  name?: string;
  title?: string;
  titleLocalized?: Record<string, string>;
  isPublic?: boolean;
  channelName?: string;
  videoItems?: ApiVideo[];
}

interface ApiQueuePage {
  result?: {
    playlist?: { id?: string; title?: string; titleLocalized?: Record<string, string>; isPublic?: boolean; channelName?: string };
    total?: number;
    items?: Array<ApiVideo & { index?: number }>;
    nextOffset?: number | null;
  };
}

/** Longest list an embed loads (pages of QUEUE_PAGE). */
export const EMBED_PLAYLIST_MAX = 500;
const QUEUE_PAGE = 100;

/**
 * A public playlist's public videos in the playlist's saved order, from the playback queue API
 * (docs/specs/PLAYLIST-PLAYBACK.md section 3; the same order every player uses, no 200 cap).
 * Before that API is deployed the older expanded playlist read is used.
 */
export const loadPublicPlaylist = cache(async (playlistId: string): Promise<EmbedPlaylist | null> => {
  const id = encodeURIComponent(playlistId);
  const first = await anonymousGet<ApiQueuePage>(`/api/playlists/${id}/queue?offset=0&limit=${QUEUE_PAGE}`);
  if (first?.result?.playlist) {
    const summary = first.result.playlist;
    if (!summary.id || summary.isPublic === false) return null;
    const items = [...(first.result.items ?? [])];
    let next = first.result.nextOffset ?? null;
    while (next !== null && items.length < EMBED_PLAYLIST_MAX) {
      const page = await anonymousGet<ApiQueuePage>(`/api/playlists/${id}/queue?offset=${next}&limit=${QUEUE_PAGE}`);
      if (!page?.result) break;
      items.push(...(page.result.items ?? []));
      next = page.result.nextOffset ?? null;
    }
    const videos = items.slice(0, EMBED_PLAYLIST_MAX).flatMap((item) => {
      const video = toEmbedVideo({ ...item, channelName: item.channelName });
      return video ? [{ ...video, listIndex: item.index }] : [];
    });
    return { id: summary.id, title: summary.title || '', titleLocalized: summary.titleLocalized, channelName: summary.channelName, videos };
  }

  const playlist = await anonymousGet<ApiPlaylist>(`/api/playlists/${id}?includeVideos=true`);
  if (!playlist || !playlist.id || playlist.isPublic === false) return null;
  const videos = (playlist.videoItems || []).map(toEmbedVideo).filter((v): v is EmbedVideo => v !== null);
  return {
    id: playlist.id,
    title: playlist.name || playlist.title || '',
    titleLocalized: playlist.titleLocalized,
    channelName: playlist.channelName,
    videos,
  };
});

export interface EmbedComment {
  id: string;
  text: string;
  dateCreated: string;
  likesCount: number;
  repliesCount: number;
  isPinned: boolean;
  authorName: string;
  /** The author's name per language (en, ar); CommentsFrame shows its own language's (#1610) */
  authorNameLocalized?: Record<string, string>;
  authorAvatar?: string;
}

export interface EmbedCommentPage {
  comments: EmbedComment[];
  nextCursor: string | null;
  total: number;
}

interface ApiCommentList {
  result?: {
    comments?: Array<{
      id: string;
      text?: string;
      dateCreated?: string;
      likesCount?: number;
      repliesCount?: number;
      isPinned?: boolean;
      isDeleted?: boolean;
      isHeld?: boolean;
      author?: { displayName?: string; displayNameLocalized?: Record<string, string>; avatarUrl?: string };
    }>;
    nextCursor?: string | null;
    total?: number;
  };
}

/** Top-level public comments, newest first. Deleted and held comments are dropped. */
export async function loadPublicComments(videoId: string, cursor?: string | null, limit = 20): Promise<EmbedCommentPage> {
  const query = new URLSearchParams({ limit: String(limit), sort: 'newest' });
  if (cursor) query.set('cursor', cursor);
  const body = await anonymousGet<ApiCommentList>(`/api/videos/${encodeURIComponent(videoId)}/comments?${query}`);
  const comments = (body?.result?.comments || [])
    .filter((c) => !c.isDeleted && !c.isHeld && c.text)
    .map((c) => ({
      id: c.id,
      text: c.text || '',
      dateCreated: c.dateCreated || '',
      likesCount: c.likesCount || 0,
      repliesCount: c.repliesCount || 0,
      isPinned: !!c.isPinned,
      authorName: c.author?.displayName || '',
      ...(c.author?.displayNameLocalized ? { authorNameLocalized: c.author.displayNameLocalized } : {}),
      authorAvatar: c.author?.avatarUrl,
    }));
  return { comments, nextCursor: body?.result?.nextCursor ?? null, total: body?.result?.total ?? comments.length };
}

export function localizedTitle(video: Pick<EmbedVideo, 'title' | 'titleLocalized'>, lang: string): string {
  return getLocalizedValue(video.titleLocalized, video.title, lang) || video.title;
}

/** A channel's public share pictures (the /og/c card): avatar and cover banner, or null. */
export interface PublicChannelImages {
  id: string;
  avatarUrl?: string;
  coverUrl?: string;
  /** The card's page colour from the channel's design (lib/channel-design/card-colour.ts) */
  pageColour?: string;
  /** The channel design's summary while its owner's tier includes it */
  design?: ChannelDesignSummary | null;
}

export const loadPublicChannelImages = cache(async (channelId: string): Promise<PublicChannelImages | null> => {
  const data = await anonymousGet<{ id?: string; avatarUrl?: unknown; coverUrl?: unknown; isDeleted?: unknown; design?: ChannelDesignSummary | null }>(`/api/channels/${encodeURIComponent(channelId)}`);
  if (!data?.id || data.isDeleted === true) return null;
  // The URL the channel page loads (normalizeImageUrl): an imported `host//key` banner is fetched as `host/key`
  const https = (v: unknown) => {
    const url = typeof v === 'string' ? normalizeImageUrl(v) : undefined;
    return url && /^https:\/\//.test(url) ? url : undefined;
  };
  const pageColour = channelCardColour(data.design) ?? undefined;
  return { id: data.id, avatarUrl: https(data.avatarUrl), coverUrl: https(data.coverUrl), ...(pageColour ? { pageColour } : {}), design: data.design ?? null };
});

/**
 * A channel's published design (GET /api/channels/:id/design, public, wiki AUN-CHANNEL-DESIGN §10),
 * read anonymously: it is the same for every viewer, and an embed never acts as the viewer.
 */
export const loadPublicChannelDesign = cache(async (channelId: string): Promise<PublicChannelDesign | null> => {
  const body = await anonymousGet<{ success?: boolean; result?: PublicChannelDesign | null }>(`/api/channels/${encodeURIComponent(channelId)}/design`);
  return body?.success === true && body.result ? body.result : null;
});
