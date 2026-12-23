/**
 * What a channel's analytics need of its videos, kept between requests, so an answer does not read
 * every video of the channel from R2 (Studio's widgets ask about once a minute).
 *
 * The ownership index says which videos count and how many views each has now. The rest (title,
 * thumbnail, reactions per day) is only in the stored record, so it is read once and kept on the edge
 * cache as numbers (VideoTally): one entry per channel, because one entry per video would be as many
 * cache reads as there are videos.
 *
 * A kept video is used only while its index row has not moved on:
 *  - every write of the record (an edit, a like, a comment) gives its row a newer version;
 *  - the view counter writes views without a version and then raises them in the row, so views come
 *    from the row once it rises above what it held when the record was read.
 * The row is read before the record, so a record is never older than the row it is kept with.
 *
 * The entry never decides whose video is whose: each request takes the ids from the index, for a
 * caller whose role was checked, and only looks them up here.
 */
import { r2Version } from '@al-ummah/shared-types';
import { type AnalyticsVideo, isOwnedVideo, loadOwnedVideos, type OwnershipLookup, tallyOf } from './analytics';
import { edgeCacheUrl, readEdgeCache, writeEdgeCache } from './edge-cache';
import { logger } from './logger';
import { type OwnedVideoRow, ownedVideoRows } from './search/ownership';

/** How long a video is kept. Its version decides whether it may be used; this only bounds a lost index write. */
export const VIDEO_TALLY_TTL_SECONDS = 6 * 60 * 60;

interface KeptVideo {
  version: number;
  /** The row's views when the record was read */
  indexViews: number;
  readAt: number;
  /** Null: the index has a row, but there is no record */
  video: AnalyticsVideo | null;
}

type KeptVideos = Record<string, KeptVideo>;

function keep(video: AnalyticsVideo): AnalyticsVideo {
  const { id, title, titleLocalized, userId, channelId, thumbnailUrl, dateCreated, views, isDeleted } = video;
  return { id, title, titleLocalized, userId, channelId, thumbnailUrl, dateCreated, views, isDeleted, tally: tallyOf(video) };
}

/** Undefined when the record could not be read: it is left out of this answer and not kept. */
async function readVideo(bucket: R2Bucket, row: OwnedVideoRow, now: number): Promise<KeptVideo | undefined> {
  try {
    const object = await bucket.get(row.id);
    const video = object ? await object.json<AnalyticsVideo | null>() : null;
    return {
      version: Math.max(r2Version(object) ?? 0, row.version),
      indexViews: row.views,
      readAt: now,
      video: video ? keep(video) : null,
    };
  } catch (error) {
    logger.warn('[analytics] Unreadable object', { key: row.id, error });
    return undefined;
  }
}

function withCurrentViews(kept: KeptVideo, row: OwnedVideoRow): AnalyticsVideo | null {
  if (!kept.video || row.views <= kept.indexViews) return kept.video;
  return { ...kept.video, views: Math.max(kept.video.views || 0, row.views) };
}

/**
 * The videos `loadOwnedVideos` gives for one channel and its owner, reading only those that changed
 * since they were kept. While the ownership index is healing it is `loadOwnedVideos`.
 */
export async function loadChannelVideos(options: {
  bucket: R2Bucket;
  requestUrl: string;
  channelId: string;
  ownerId: string;
  lookup: OwnershipLookup;
  /** The fallback scan stopped at its bound, so the list may miss videos */
  onIncomplete?: () => void;
}): Promise<AnalyticsVideo[]> {
  const { bucket, channelId, ownerId, lookup } = options;
  const channelIds = new Set([channelId]);
  const rows = await ownedVideoRows(lookup.env, ownerId, [channelId]);
  if (!rows) return loadOwnedVideos(bucket, ownerId, channelIds, undefined, lookup, options.onIncomplete);
  if (rows.length === 0) return [];

  const now = Date.now();
  const url = edgeCacheUrl(options.requestUrl, `channel-videos/v1/${encodeURIComponent(channelId)}`);
  const kept = await readEdgeCache<KeptVideos>(url) ?? {};
  const isCurrent = (row: OwnedVideoRow, entry: KeptVideo | undefined): entry is KeptVideo =>
    !!entry && row.version > 0 && entry.version >= row.version && now - entry.readAt < VIDEO_TALLY_TTL_SECONDS * 1000;

  let reads = 0;
  const entries = await Promise.all(rows.map((row) => {
    const entry = Object.hasOwn(kept, row.id) ? kept[row.id] : undefined;
    if (isCurrent(row, entry)) return entry;
    reads++;
    return readVideo(bucket, row, now);
  }));

  const next: KeptVideos = {};
  const videos: AnalyticsVideo[] = [];
  rows.forEach((row, i) => {
    const entry = entries[i];
    if (!entry) return;
    next[row.id] = entry;
    const video = withCurrentViews(entry, row);
    if (isOwnedVideo(video, ownerId, channelIds)) videos.push(video);
  });
  if (reads > 0) writeEdgeCache(url, next, VIDEO_TALLY_TTL_SECONDS, lookup.waitUntil);
  return videos;
}
