/**
 * Channel section content, populated on the server for every section type
 * (docs/specs/CHANNEL-SECTIONS.md §4, §8.3).
 *
 * Every populator returns only what anyone may see: public, ready, not
 * removed videos; public playlists; listable channels; published public
 * posts; streams without keys. Removed content is filtered here, at read
 * time, so nothing has to clean up stored section ids.
 */

import { FALLBACK_SCAN_OBJECTS } from './scanBudget';
import { subscribedChannelIds } from './subscription-store';
import { countSubscribers } from './subscriptions';
import R2Repository, { NonVideoRepository } from './r2Repo';
import type { LiveStreamRecord } from './live/streams';
import {
  CHANNEL_SECTION_CONSTRAINTS,
  ChannelSection,
  ChannelSectionView,
  Channel,
  CommunityPost,
  creditedStreamsQuery,
  creditedVideoArms,
  hasKidsProtections,
  isShort,
  Profile,
  type SearchDb,
  VideoObject,
} from '@al-ummah/shared-types';
import { logger } from './logger';
import { channelVideosFromIndex } from './search/channelVideoIndex';
import { isOwnersRecord, readCredits } from './search/creditedPage';
import { playlistListIds, scheduleOwnershipHeal } from './search/ownership';
import { LIVE_NOW, PAST, UPCOMING, channelLiveStreams, isListedRecording, premieresAreOn } from './live/channelStreams';
import { isSystemPlaylist, listLikedIds } from './library';
import { toPlaylistResponse } from './playlists';
import { withPlaylistCovers } from './playlistCovers';
import { isPostPublic } from './community-posts';
import { shownAskedPost } from '@al-ummah/shared-types';
import { withPostCounts } from './post-counters';
import { withEffectiveComments } from './contentFlags';
import { transformChannelSectionToView, transformVideoToView } from './transformations';
import { hasValidSectionConsent } from './channelSectionAccess';
import { clampItemCount, isListableChannel, isListablePlaylist, isListableVideo } from './channelSectionRules';
import { channelNameFields } from './channelName';
import { toPublicChannels } from './public-views';
import { isVideoObjectKey } from './discovery';

/**
 * Public-safe channel summary returned in populated section content.
 * Deliberately excludes owner email, subscriber lists and other private fields.
 */
export interface PublicChannelSummary {
  id: string;
  name: string;
  nameLocalized?: Record<string, string>;
  description?: string;
  descriptionLocalized?: Record<string, string>;
  avatarUrl?: string;
  coverUrl?: string;
  handle?: string;
  isVerified?: boolean;
  subscribersCount: number;
  videosCount: number;
}

/** A live stream as shown in a section: no stream key, RTMP URL or reactions */
export interface SectionLiveStream {
  id: string;
  title: string;
  titleLocalized?: Record<string, string>;
  channelId: string;
  channelName?: string;
  thumbnailUrl?: string;
  madeForKids?: true;
  status: 'scheduled' | 'live' | 'ended' | 'cancelled';
  currentViewers?: number;
  scheduledStartTime?: string;
  actualStartTime?: string;
  actualEndTime?: string;
  duration?: number;
}

/** A community post as shown on the Home tab (compact card) */
export interface CommunityPostSummary {
  id: string;
  channelId: string;
  type: string;
  content?: string;
  image?: { url: string; width: number; height: number };
  videoId?: string;
  gifUrl?: string;
  poll?: { question: string; optionsCount: number };
  likes: number;
  comments: number;
  pinned: boolean;
  createdAt: string;
}

export interface SectionContent {
  videos?: VideoObject[];
  playlist?: Record<string, unknown>;
  playlists?: Record<string, unknown>[];
  channels?: PublicChannelSummary[];
  streams?: SectionLiveStream[];
  posts?: CommunityPostSummary[];
  spotlight?: { trailer?: VideoObject; returning?: VideoObject };
}

/** Why an editor sees a section that visitors don't (spec §4, key under channelManage.sections.emptyHints) */
export type EmptyHint =
  | 'noContent'
  | 'consentMissing'
  | 'communityTabHidden'
  | 'loadFailed';

export interface PopulatedSection {
  content: SectionContent;
  isEmpty: boolean;
  emptyHint?: EmptyHint;
}

type StoredChannel = Channel & {
  subscribers?: unknown[];
  subscriptions?: unknown[];
  videos?: unknown[];
  isSuspended?: boolean;
  handle?: string;
};

type StoredVideo = VideoObject & { uploadStatus?: string; duration?: number; isLive?: boolean };

/** Characters of post text kept for the compact card (the card clamps to 4 lines) */
const POST_TEXT_MAX = 500;
/** Post ids read from the channel index to fill a community section */
const POST_SCAN = 50;
/** Liked ids read per section (the newest likes; non-public ones are skipped) */
const LIKED_SCAN = 50;

function toPublicChannelSummary(channel: StoredChannel): PublicChannelSummary {
  return {
    id: channel.id,
    name: channel.name,
    nameLocalized: channel.nameLocalized,
    description: channel.description,
    descriptionLocalized: channel.descriptionLocalized,
    avatarUrl: channel.avatarUrl,
    coverUrl: channel.coverUrl,
    handle: channel.handle,
    isVerified: channel.isVerified,
    subscribersCount: Array.isArray(channel.subscriptions) && channel.subscriptions.length > 0
      ? countSubscribers(channel.subscriptions as never)
      : (channel.subscribersCount || 0),
    videosCount: Array.isArray(channel.videos) ? channel.videos.length : channel.videosCount || 0,
  };
}

/** Shelf view of a video: the public view without the comment list (cards only need the count) */
function toShelfVideo(video: StoredVideo, channel?: StoredChannel | null): VideoObject {
  const view = transformVideoToView(video as never, channel as never) as unknown as VideoObject & { comments?: unknown[] };
  return { ...view, comments: [] } as VideoObject;
}

/**
 * Content of one section. `channel` is the section's channel (already loaded
 * by the caller). Never throws: a failing source is logged and the section is
 * reported empty with `loadFailed`, so one section can't fail the Home tab.
 */
/**
 * How upload sections treat Shorts. Recent and Popular uploads list every
 * upload, Shorts included, unless the channel has its own Shorts section
 * (then they stay long-form so nothing is listed twice). Owner, 2026-11-10.
 */
export interface SectionPopulateOptions {
  /** The channel has a visible Shorts section */
  hasShortsSection?: boolean;
}

export async function populateSection(
  section: ChannelSection | ChannelSectionView,
  env: any,
  channel?: StoredChannel | null,
  options: SectionPopulateOptions = {},
): Promise<PopulatedSection> {
  const owner = channel ?? (await new R2Repository<StoredChannel>(env.channels).getObject(section.channelId));
  try {
    if ((section.type === 'subscribed_channels' || section.type === 'liked_videos') && !hasValidSectionConsent(section as ChannelSection, owner)) {
      return { content: {}, isEmpty: true, emptyHint: 'consentMissing' };
    }
    if (section.type === 'community_posts' && !(await isCommunityTabVisible(env, section.channelId))) {
      return { content: {}, isEmpty: true, emptyHint: 'communityTabHidden' };
    }
    const content = await withViewerComments(await populateSectionContent(section, env, owner, options), env);
    const isEmpty = isSectionContentEmpty(section.type, content);
    return isEmpty ? { content, isEmpty, emptyHint: 'noContent' } : { content, isEmpty };
  } catch (error) {
    logger.error('[SectionPopulator] Section failed to populate', {
      sectionId: section.id,
      channelId: section.channelId,
      type: section.type,
      error: error instanceof Error ? error.message : String(error),
    });
    return { content: {}, isEmpty: true, emptyHint: 'loadFailed' };
  }
}

/** The videos of a section with the comment setting that applies to a viewer (lib/contentFlags) */
async function withViewerComments(content: SectionContent, env: any): Promise<SectionContent> {
  const videos = content.videos && (await withEffectiveComments(env, content.videos));
  const { trailer, returning } = content.spotlight ?? {};
  const spotlight = content.spotlight && {
    ...(trailer ? { trailer: (await withEffectiveComments(env, [trailer]))[0] } : {}),
    ...(returning ? { returning: (await withEffectiveComments(env, [returning]))[0] } : {}),
  };
  return { ...content, ...(videos ? { videos } : {}), ...(spotlight ? { spotlight } : {}) };
}

/** True when a section has nothing a visitor could see */
export function isSectionContentEmpty(type: string, content: SectionContent): boolean {
  switch (type) {
    case 'channel_spotlight':
      return !content.spotlight?.trailer && !content.spotlight?.returning;
    case 'multiple_playlists':
    case 'created_playlists':
      return !content.playlists?.length;
    case 'single_playlist':
      return !content.playlist || !content.videos?.length;
    case 'featured_channels':
    case 'subscribed_channels':
      return !content.channels?.length;
    case 'live_streams':
      return !content.streams?.length;
    case 'collaborations':
      return !content.videos?.length && !content.streams?.length;
    case 'community_posts':
      return !content.posts?.length;
    default:
      return !content.videos?.length;
  }
}

/**
 * Content for a section by type. Throws on a storage failure (populateSection
 * turns that into an empty section).
 */
export async function populateSectionContent(
  section: ChannelSection | ChannelSectionView,
  env: any,
  channel?: StoredChannel | null,
  options: SectionPopulateOptions = {},
): Promise<SectionContent> {
  const s = section as ChannelSection & { content?: ChannelSectionView['content'] };
  const itemCount = clampItemCount(section.type as never, section.itemCount || undefined);
  const owner = channel ?? (await new R2Repository<StoredChannel>(env.channels).getObject(section.channelId));
  const uploadsForm: UploadForm = options.hasShortsSection ? 'long' : 'all';

  switch (section.type) {
    case 'channel_spotlight':
      return { spotlight: await getSpotlight(s, env, owner) };
    case 'featured_videos':
      return { videos: await getVideosByIds(s.videoIds?.length ? s.videoIds : s.content?.videoIds ?? [], env) };
    case 'recent_uploads':
      return { videos: await getChannelUploads(section.channelId, itemCount, env, 'latest', uploadsForm, owner) };
    case 'popular_uploads':
      return { videos: await getChannelUploads(section.channelId, itemCount, env, 'popular', uploadsForm, owner) };
    case 'shorts':
      return { videos: await getChannelUploads(section.channelId, itemCount, env, s.sort === 'popular' ? 'popular' : 'latest', 'shorts', owner) };
    case 'live_streams':
      return { streams: await getLiveStreams(section.channelId, itemCount, env, s.liveFilter === 'past' ? 'past' : 'live_and_upcoming', owner) };
    case 'collaborations':
      return getCollaborations(section.channelId, itemCount, env);
    case 'liked_videos':
      return { videos: await getLikedVideos(owner, itemCount, env) };
    case 'subscribed_channels':
      return { channels: await getSubscribedChannels(section.channelId, itemCount, env, owner) };
    case 'featured_channels':
      return { channels: await getChannelsByIds(s.channelIds?.length ? s.channelIds : s.content?.channelIds ?? [], section.channelId, env) };
    case 'single_playlist':
      return getSinglePlaylist(s.playlistId || s.content?.playlistId, section.channelId, itemCount, env);
    case 'multiple_playlists':
      return { playlists: await getPlaylistsByIds(s.playlistIds?.length ? s.playlistIds : s.content?.playlistIds ?? [], section.channelId, env) };
    case 'created_playlists':
      return { playlists: await getChannelPlaylists(section.channelId, itemCount, env) };
    case 'community_posts':
      return { posts: await getCommunityPosts(section.channelId, itemCount, s.postMode === 'pinned' ? 'pinned' : 'latest', env) };
    default:
      return {};
  }
}

/** Long-form only, Shorts only, or every upload (never live streams) */
type UploadForm = 'long' | 'shorts' | 'all';

/** Parallel reads per batch when there is no index and the bucket is scanned */
const SCAN_CONCURRENCY = 25;

/**
 * A channel's public uploads (long-form or Shorts), newest first or most
 * viewed first. Answered from the ownership index (D1); a bounded bucket scan
 * without one (a local run).
 */
async function getChannelUploads(
  channelId: string,
  limit: number,
  env: any,
  sort: 'latest' | 'popular',
  form: UploadForm,
  channel?: StoredChannel | null,
): Promise<VideoObject[]> {
  const videoRepo = new R2Repository<StoredVideo>(env.videos);
  // The shared Short rule (length and shape), as the index applies it
  const isListed = (video: StoredVideo | null): video is StoredVideo =>
    !!video &&
    video.channelId === channelId &&
    isListableVideo(video) &&
    !video.isLive &&
    (form === 'all' || (form === 'shorts' ? isShort(video) : !isShort(video)));

  const indexed = await channelVideosFromIndex<StoredVideo>(env, {
    channelId,
    cursor: undefined,
    limit,
    query: { sort, privateFor: null, isPublic: true, ...(form === 'shorts' ? { shortsOnly: true } : form === 'long' ? { longFormOnly: true } : { notLive: true }) },
    load: (id) => videoRepo.getObject(id),
    // The index already applied the Short rule; re-check only visibility so the rule lives in one place
    isListed: (video): video is StoredVideo => !!video && video.channelId === channelId && isListableVideo(video),
  });
  if (indexed) return indexed.videos.map((v) => toShelfVideo(v, channel));

  logger.info('[SectionPopulator] Ownership index unavailable; scanning bucket', { channelId, sort, form });
  const listResult = await env.videos.list({ limit: FALLBACK_SCAN_OBJECTS });
  const keys: string[] = (listResult.objects || []).map((obj: { key: string }) => obj.key).filter(isVideoObjectKey);
  const videos: StoredVideo[] = [];
  for (let i = 0; i < keys.length; i += SCAN_CONCURRENCY) {
    const batch = await Promise.all(keys.slice(i, i + SCAN_CONCURRENCY).map((key) => videoRepo.getObject(key)));
    videos.push(...batch.filter(isListed));
  }
  videos.sort((a, b) =>
    sort === 'popular' ? (b.views || 0) - (a.views || 0) : new Date(b.dateCreated).getTime() - new Date(a.dateCreated).getTime(),
  );
  return videos.slice(0, limit).map((v) => toShelfVideo(v, channel));
}

/**
 * The newest `limit` videos, Shorts and recordings of other channels that credit this one (AUN-958, R14), each
 * under the name of the channel it belongs to. The index does not know a review and may lag, so every record is
 * checked again as anyone would see it; one that fails is left out, not replaced.
 */
async function getCollaborations(channelId: string, limit: number, env: any): Promise<SectionContent> {
  const db = env.SEARCH_DB as SearchDb | undefined;
  if (!db) return {};
  const [videos, recordings] = await Promise.all([
    readCredits(db, creditedVideoArms({ channelId, sort: 'latest', format: 'all', limit })),
    readCredits(db, [creditedStreamsQuery(channelId, limit)]),
  ]);
  const newest = [...videos.map((row) => ({ ...row, recording: false })), ...recordings.map((row) => ({ ...row, recording: true }))]
    .filter((row) => row.payload)
    .sort((a, b) => b.k0 - a.k0 || (a.k1 < b.k1 ? -1 : 1))
    .slice(0, limit);
  const videoRepo = new R2Repository<StoredVideo>(env.videos);
  const streamRepo = new NonVideoRepository<LiveStreamRecord>(env.videos);
  const shown = await Promise.all(
    newest.map(async (row): Promise<{ video?: VideoObject; stream?: SectionLiveStream }> => {
      const owner = JSON.parse(row.payload!) as StoredChannel;
      if (row.recording) {
        const stream = await streamRepo.getObject(`livestream:${row.k1}`);
        return stream && isOwnersRecord(stream, owner as never) && isListedRecording(stream) ? { stream: toSectionStream(stream, owner) } : {};
      }
      const video = await videoRepo.getObject(row.k1);
      return isListableVideo(video) && isOwnersRecord(video, owner as never) ? { video: toShelfVideo(video as StoredVideo, owner) } : {};
    }),
  );
  return { videos: shown.flatMap((s) => s.video ?? []), streams: shown.flatMap((s) => s.stream ?? []) };
}

/** Spotlight videos: each must still be a listable video of this channel */
async function getSpotlight(section: ChannelSection, env: any, channel?: StoredChannel | null): Promise<SectionContent['spotlight']> {
  const repo = new R2Repository<StoredVideo>(env.videos);
  const load = async (id?: string) => {
    if (!id) return undefined;
    const video = await repo.getObject(id);
    return isListableVideo(video) && video.channelId === section.channelId ? toShelfVideo(video, channel) : undefined;
  };
  const [trailer, returning] = await Promise.all([load(section.trailerVideoId), load(section.returningVideoId)]);
  return { ...(trailer ? { trailer } : {}), ...(returning ? { returning } : {}) };
}

/** Videos by id in the given order; unavailable ones are skipped. Each carries its own channel's name. */
export async function getVideosByIds(videoIds: string[], env: any): Promise<VideoObject[]> {
  const videoRepo = new R2Repository<StoredVideo>(env.videos);
  const channelRepo = new R2Repository<StoredChannel>(env.channels);
  const videos = (await Promise.all(videoIds.map((id) => videoRepo.getObject(id)))).filter(isListableVideo) as StoredVideo[];
  const channelIds = [...new Set(videos.map((v) => v.channelId).filter(Boolean))];
  const channels = new Map((await Promise.all(channelIds.map((id) => channelRepo.getObject(id)))).filter(Boolean).map((c) => [c!.id, c!]));
  // A video of a channel that is gone or hidden is not shown either
  return videos.filter((v) => isListableChannel(channels.get(v.channelId) as never)).map((v) => toShelfVideo(v, channels.get(v.channelId)));
}

/** The channel owner's likes, newest first, public videos only. Consent is checked by the caller. */
async function getLikedVideos(channel: StoredChannel | null | undefined, limit: number, env: any): Promise<VideoObject[]> {
  if (!channel?.userId || !env.NOTIFICATIONS_DB) return [];
  const { items } = await listLikedIds(env.NOTIFICATIONS_DB, channel.userId, { limit: LIKED_SCAN });
  const videos = await getVideosByIds(items.map((i) => i.videoId), env);
  return videos.slice(0, limit);
}

/** Hand-picked channels in order: not this channel, and only listable ones */
async function getChannelsByIds(channelIds: string[], selfId: string, env: any): Promise<PublicChannelSummary[]> {
  const repo = new R2Repository<StoredChannel>(env.channels);
  const unique = [...new Set(channelIds)].filter((id) => id && id !== selfId);
  const channels = await Promise.all(unique.map((id) => repo.getObject(id)));
  return withLiveCounts(channels.filter((c): c is StoredChannel => isListableChannel(c as never)), env);
}

/**
 * Channel cards with the counts the channel page shows: subscribers from D1 and videos from the
 * ownership index (uploads never append to the stored `channel.videos`, so the stored count read
 * "No videos" on a channel with videos, #1669 audit). The stored counts stay when those fail.
 */
async function withLiveCounts(channels: StoredChannel[], env: any): Promise<PublicChannelSummary[]> {
  const summaries = channels.map(toPublicChannelSummary);
  if (!channels.length) return summaries;
  try {
    const views = await toPublicChannels(env.NOTIFICATIONS_DB, channels as never, env);
    views.forEach((view, i) => {
      if (typeof view?.subscribersCount === 'number') summaries[i].subscribersCount = view.subscribersCount;
      if (typeof view?.videosCount === 'number') summaries[i].videosCount = view.videosCount;
    });
  } catch (error) {
    logger.warn('[ChannelSections] Live channel counts failed; stored counts kept', { error: error instanceof Error ? error.message : String(error) });
  }
  return summaries;
}

/**
 * The channels the channel owner is subscribed to. Shown only with the
 * owner's opt-in (checked by the caller); listable channels only.
 */
async function getSubscribedChannels(channelId: string, limit: number, env: any, channel?: StoredChannel | null): Promise<PublicChannelSummary[]> {
  if (!channel?.userId) return [];
  const profile = await new R2Repository<Profile>(env.profiles).getObject(channel.userId);
  // D1 subscriptions plus legacy entries of channels not imported yet (AV-4/AV-6)
  const subscribedTo = (await subscribedChannelIds(env.NOTIFICATIONS_DB, channel.userId, profile?.subscribedTo)).filter((id) => id !== channelId);
  const repo = new R2Repository<StoredChannel>(env.channels);
  const listed: StoredChannel[] = [];
  for (const id of subscribedTo) {
    if (listed.length >= limit) break;
    const subscribed = await repo.getObject(id);
    if (isListableChannel(subscribed as never)) listed.push(subscribed!);
  }
  return withLiveCounts(listed, env);
}

type StoredPlaylist = { id: string; channelId?: string; userId?: string; title?: string; videos?: string[]; isPublic?: boolean; isDeleted?: boolean; isHidden?: boolean; dateCreated?: string; dateModified?: string; thumbnailUrl?: string };

async function getSinglePlaylist(playlistId: string | undefined, channelId: string, limit: number, env: any): Promise<SectionContent> {
  if (!playlistId) return {};
  const playlist = await new R2Repository<StoredPlaylist>(env.playlists).getObject(playlistId);
  if (!isListablePlaylist(playlist) || playlist.channelId !== channelId) return {};
  const videos = await getVideosByIds((playlist.videos ?? []).slice(0, limit * 2), env);
  const [withCover] = await withPlaylistCovers(env, [toPlaylistResponse(playlist as never)]);
  return { playlist: withCover as unknown as Record<string, unknown>, videos: videos.slice(0, limit) };
}

async function getPlaylistsByIds(playlistIds: string[], channelId: string, env: any): Promise<Record<string, unknown>[]> {
  const repo = new R2Repository<StoredPlaylist>(env.playlists);
  const playlists = (await Promise.all([...new Set(playlistIds)].map((id) => repo.getObject(id)))).filter(
    (p): p is StoredPlaylist => isListablePlaylist(p) && p.channelId === channelId,
  );
  return (await withPlaylistCovers(env, playlists.map((p) => toPlaylistResponse(p as never)))) as unknown as Record<string, unknown>[];
}

/**
 * The channel's public playlists, newest first: one page of the ownership
 * index (kind 'playlist'), so a channel's playlists are found however many
 * playlists the bucket holds. A bounded bucket slice without an index (a
 * local run).
 */
async function getChannelPlaylists(channelId: string, limit: number, env: any): Promise<Record<string, unknown>[]> {
  const repo = new R2Repository<StoredPlaylist>(env.playlists);
  const listable = (p: StoredPlaylist | null): p is StoredPlaylist =>
    !!p && isListablePlaylist(p) && p.channelId === channelId && !isSystemPlaylist(p);
  const indexed = await playlistListIds(env, { channelId, sort: 'latest', limit, privateFor: null });
  let own: StoredPlaylist[];
  if (indexed) {
    if (indexed.incomplete) scheduleOwnershipHeal(env, null, 'playlist');
    own = (await Promise.all(indexed.ids.map((id) => repo.getObject(id).catch(() => null)))).filter(listable);
  } else {
    const page = await repo.listObjects(FALLBACK_SCAN_OBJECTS);
    own = (page.items || [])
      .filter(listable)
      .sort((a, b) => new Date(b.dateCreated || 0).getTime() - new Date(a.dateCreated || 0).getTime())
      .slice(0, limit);
  }
  return (await withPlaylistCovers(env, own.map((p) => toPlaylistResponse(p as never)))) as unknown as Record<string, unknown>[];
}

const timeOf = (value?: string) => {
  const t = value ? new Date(value).getTime() : NaN;
  return Number.isNaN(t) ? 0 : t;
};

/**
 * Live and upcoming, or past streams with a recording: what a visitor finds on the Live tab, in its order
 * (lib/live/channelStreams.ts). The answer is shared, so nobody's private streams are in it.
 */
async function getLiveStreams(channelId: string, limit: number, env: any, filter: 'live_and_upcoming' | 'past', channel?: StoredChannel | null): Promise<SectionLiveStream[]> {
  const { streams } = await channelLiveStreams(env, {
    channelId,
    viewer: { manages: false, premieresOn: await premieresAreOn(env) },
    limit,
    places: filter === 'past' ? [PAST] : [LIVE_NOW, UPCOMING],
  });
  return streams.map((st) => toSectionStream(st, channel));
}

function toSectionStream(stream: LiveStreamRecord, channel?: StoredChannel | null): SectionLiveStream {
  const st = stream as unknown as SectionLiveStream;
  return {
    id: st.id,
    title: st.title,
    ...(st.titleLocalized ? { titleLocalized: st.titleLocalized } : {}),
    channelId: st.channelId,
    ...channelNameFields(channel),
    thumbnailUrl: st.thumbnailUrl,
    ...(hasKidsProtections(stream as never) ? { madeForKids: true as const } : {}),
    status: st.status,
    currentViewers: st.currentViewers,
    scheduledStartTime: st.scheduledStartTime,
    actualStartTime: st.actualStartTime,
    actualEndTime: st.actualEndTime,
    duration:
      st.actualEndTime && st.actualStartTime ? Math.floor((timeOf(st.actualEndTime) - timeOf(st.actualStartTime)) / 1000) : undefined,
  };
}

/** False when the owner hid the Community tab (the section then has nowhere to link) */
async function isCommunityTabVisible(env: any, channelId: string): Promise<boolean> {
  if (!env.channel_tabs) return true;
  const config = await new R2Repository<{ tabs?: Array<{ id: string; visible: boolean }> }>(env.channel_tabs).getObject(`channel-tabs/${channelId}`);
  const tab = config?.tabs?.find((t) => t.id === 'community');
  return tab ? tab.visible !== false : true;
}

/**
 * Published, public-visibility posts of the channel, newest first; `pinned`
 * keeps pinned posts only. Subscriber and member posts never reach Home
 * (its response is shared and cached).
 */
async function getCommunityPosts(channelId: string, limit: number, mode: 'latest' | 'pinned', env: any): Promise<CommunityPostSummary[]> {
  const bucket: R2Bucket = env.community_posts;
  if (!bucket) return [];
  const indexObj = await bucket.get(`posts/${channelId}/index.json`);
  if (!indexObj) return [];
  const index = (await indexObj.json()) as { postIds?: string[] };
  const ids = (index.postIds ?? []).slice(0, POST_SCAN);
  const loaded = await Promise.all(
    ids.map(async (id) => {
      const obj = await bucket.get(`posts/${channelId}/${id}.json`);
      return obj ? ((await obj.json()) as CommunityPost) : null;
    }),
  );
  const now = Date.now();
  const visible = loaded.filter(
    (p): p is CommunityPost =>
      !!p &&
      isPostPublic(p) &&
      (!p.scheduledAt || timeOf(p.scheduledAt) <= now) &&
      (mode === 'latest' || p.pinned === true),
  );
  visible.sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt));
  const page = visible.slice(0, Math.min(limit, CHANNEL_SECTION_CONSTRAINTS.MAX_POST_COUNT));
  await withPostCounts(env.NOTIFICATIONS_DB, page);
  return page.map((stored) => {
    const p = shownAskedPost(stored);
    const image = p.images?.[0];
    const text = p.content ?? '';
    return {
      id: p.id,
      channelId: p.channelId,
      type: p.type,
      ...(text ? { content: text.length > POST_TEXT_MAX ? `${text.slice(0, POST_TEXT_MAX)}…` : text } : {}),
      ...(image ? { image: { url: image.url, width: image.width, height: image.height } } : {}),
      ...(p.videoId ? { videoId: p.videoId } : {}),
      ...(p.gif?.url ? { gifUrl: p.gif.url } : {}),
      ...(p.poll ? { poll: { question: p.poll.question, optionsCount: p.poll.options?.length ?? 0 } } : {}),
      likes: p.likes || 0,
      comments: p.comments || 0,
      pinned: p.pinned === true,
      createdAt: p.createdAt,
    };
  });
}

/** Section view plus its populated content (GET …/sections/populated) */
export async function transformChannelSectionWithContent(
  section: ChannelSection,
  env: any,
  channel?: StoredChannel | null,
  options: SectionPopulateOptions = {},
): Promise<ChannelSectionView & { populatedContent: SectionContent; isEmpty: boolean; emptyHint?: EmptyHint }> {
  const populated = await populateSection(section, env, channel, options);
  return {
    ...transformChannelSectionToView(section, channel),
    populatedContent: populated.content,
    isEmpty: populated.isEmpty,
    ...(populated.emptyHint ? { emptyHint: populated.emptyHint } : {}),
  };
}
