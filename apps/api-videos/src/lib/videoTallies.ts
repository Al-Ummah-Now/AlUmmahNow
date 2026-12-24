/**
 * What a channel's analytics need of its videos, kept between requests, so an answer does not read
 * every video of the channel from R2 (Studio's widgets ask about once a minute).
 *
 * The ownership index says which videos count and how many views each has now. The rest (title,
 * thumbnail, reactions per day) is only in the stored record, so it is read once and kept as numbers
 * (VideoTally) in two places:
 *  - on the edge cache, one entry per channel, because one entry per video would be as many cache reads
 *    as there are videos;
 *  - in SEARCH_DB, one row per video for every location (search/videoTallyStore.ts), so the first request
 *    of a location, and the one after the edge entry ran out, does not read every record.
 *
 * A kept video is used only while its index row has not moved on:
 *  - every write of the record (an edit, a like, a comment) gives its row a newer version;
 *  - the view counter writes views without a version and then raises them in the row, so views come
 *    from the row once it rises above what it held when the record was read.
 * If an index write is lost, the version says nothing: each time a location goes to the shared rows, it
 * reads the oldest of them that are past VIDEO_TALLY_TTL_SECONDS again, TALLY_REFRESH_READS at most.
 * The row is read before the record, so a record is never older than the row it is kept with.
 *
 * The entry never decides whose video is whose: each request takes the ids from the index, for a
 * caller whose role was checked, and only looks them up here.
 */
import { r2Version, type SearchDb } from '@al-ummah/shared-types';
import { type AnalyticsVideo, isOwnedVideo, loadOwnedVideos, type OwnershipLookup } from './analytics';
import { edgeCacheUrl, readEdgeCache, writeEdgeCache } from './edge-cache';
import { logger } from './logger';
import { type OwnedVideoRow, ownedVideoRows } from './search/ownership';
import { keptFields, type KeptVideo, readTallies, writeTallies } from './search/videoTallyStore';

/** How long a video is kept. Its version decides whether it may be used; this only bounds a lost index write. */
export const VIDEO_TALLY_TTL_SECONDS = 6 * 60 * 60;

/** Shared tallies past that time that one request reads again. */
export const TALLY_REFRESH_READS = 25;

type KeptVideos = Record<string, KeptVideo>;

/** Undefined when the record could not be read: it is left out of this answer and not kept. */
async function readVideo(bucket: R2Bucket, row: OwnedVideoRow, now: number): Promise<KeptVideo | undefined> {
  try {
    const object = await bucket.get(row.id);
    const video = object ? await object.json<AnalyticsVideo | null>() : null;
    return {
      version: Math.max(r2Version(object) ?? 0, row.version),
      indexViews: row.views,
      readAt: now,
      video: video ? keptFields(video) : null,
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
 * The videos `loadOwnedVideos` gives for one channel and its owner, reading from R2 only those
 * that changed since they were kept. While the ownership index is healing it is `loadOwnedVideos`.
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
    !!entry && row.version > 0 && entry.version >= row.version;
  const isRecent = (entry: KeptVideo) => now - entry.readAt < VIDEO_TALLY_TTL_SECONDS * 1000;

  const found = new Map<string, KeptVideo>();
  const missing: OwnedVideoRow[] = [];
  for (const row of rows) {
    const entry = Object.hasOwn(kept, row.id) ? kept[row.id] : undefined;
    if (isCurrent(row, entry) && isRecent(entry)) found.set(row.id, entry);
    else missing.push(row);
  }
  if (missing.length > 0) {
    const db = lookup.env.SEARCH_DB as SearchDb;
    const shared = await readTallies(db, missing.map((row) => row.id)).catch((error) => {
      logger.warn('[analytics] Shared tallies unavailable, reading the records', { channelId, error: error instanceof Error ? error.message : String(error) });
      return new Map<string, KeptVideo>();
    });
    const usable = missing.filter((row) => isCurrent(row, shared.get(row.id)));
    const again = new Set(usable
      .filter((row) => !isRecent(shared.get(row.id)!))
      .sort((a, b) => shared.get(a.id)!.readAt - shared.get(b.id)!.readAt)
      .slice(0, TALLY_REFRESH_READS));
    // Kept here for the full time: this location checked it now
    for (const row of usable) if (!again.has(row)) found.set(row.id, { ...shared.get(row.id)!, readAt: now });

    const read: Array<[string, KeptVideo]> = [];
    await Promise.all(missing.map(async (row) => {
      if (found.has(row.id)) return;
      const entry = await readVideo(bucket, row, now);
      if (!entry) return;
      found.set(row.id, entry);
      read.push([row.id, entry]);
    }));
    if (read.length > 0) {
      const write = writeTallies(db, read).catch((error) => logger.warn('[analytics] Shared tallies not written', { channelId, error: error instanceof Error ? error.message : String(error) }));
      if (lookup.waitUntil) lookup.waitUntil(write);
      else await write;
    }
  }

  const next: KeptVideos = {};
  const videos: AnalyticsVideo[] = [];
  rows.forEach((row) => {
    const entry = found.get(row.id);
    if (!entry) return;
    next[row.id] = entry;
    const video = withCurrentViews(entry, row);
    if (isOwnedVideo(video, ownerId, channelIds)) videos.push(video);
  });
  if (missing.length > 0) writeEdgeCache(url, next, VIDEO_TALLY_TTL_SECONDS, lookup.waitUntil);
  return videos;
}
