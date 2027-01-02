/**
 * Video cards kept between requests, so a list does not read every video it shows from R2 each time
 * (#864). The search index ranks a list, but its row is not the whole card (the description is cut, the
 * URLs, owner and dates are missing), so the card is built from the stored video once and kept on the
 * edge cache, shared by every isolate of the colo and by every list the video appears in.
 *
 * A kept card is used only when both hold, else the video is read from R2:
 *  - still public: the video's visibility epoch (shared-types discovery-visibility.ts) is the one read
 *    before the card was built. Every write that withdraws a video (private, unlisted, deleted, hidden,
 *    held, scheduled, processing) marks it before it reaches R2, so a card cannot outlive its video,
 *    whatever the index says. While a mark is pending, or the marks cannot be read, no card is used.
 *  - current: it was built from the version the index row was written from, or a later one. An index row
 *    follows every write of the video, so an edit is a new version.
 */
import { r2Version } from '@al-ummah/shared-types';
import { isDiscoverable, videoCard, type DiscoveryVideo, type VideoCard } from './discovery';
import { edgeCacheUrl, readEdgeCache, writeEdgeCache } from './edge-cache';
import R2Repository from './r2Repo';

/**
 * How long a card is kept. Epoch and version decide whether it may be used; this only bounds how long
 * a card is out of date when an index write was lost (the repair job rewrites the row, at the latest the weekly reconcile pass).
 */
export const VIDEO_CARD_TTL_SECONDS = 6 * 60 * 60;

/** What is kept of a video, under `field`, with what decides whether it may be used. */
type Stored<F extends string, T> = { [K in F]: T } & {
  /** R2 `uploaded` time of the object it was built from */
  version: number;
  /** The video's visibility epoch, read before that object */
  epoch: string;
};

export interface KeptVideoOptions {
  bucket: R2Bucket;
  requestUrl: string;
  /** Read in this request (lib/ranking/homeCache.ts readVisibilityEpochs) */
  epochs: Promise<(id: string) => string | null>;
  waitUntil: ((promise: Promise<unknown>) => void) | null;
}

/**
 * Reads what a list shows of one video: what was kept of it, when that may still be used (see above), else its record.
 * `build` makes what is kept from a record, null for one that not everyone may see: that is never kept.
 * Throws when the record cannot be read.
 */
export function keptVideoReader<R extends object, F extends string, T>(
  options: KeptVideoOptions & { name: string; field: F; ttlSeconds: number; logLevel?: 'warn'; build: (record: R) => T | null },
): (video: { id: string; indexVersion?: number }) => Promise<{ kept: T } | { record: R | null }> {
  const repo = new R2Repository<R>(options.bucket);
  return async ({ id, indexVersion }) => {
    const epoch = (await options.epochs)(id);
    const url = epoch === null ? null : edgeCacheUrl(options.requestUrl, `${options.name}/${encodeURIComponent(id)}`);
    if (url && indexVersion) {
      const stored = await readEdgeCache<Stored<F, T>>(url);
      if (stored && stored.epoch === epoch && stored.version >= indexVersion) return { kept: stored[options.field] };
    }
    let version: number | undefined;
    const record = await repo.getObject(id, { ...(options.logLevel ? { logLevel: options.logLevel } : {}), onRead: (object) => { version = r2Version(object); } });
    const built = url && version && record ? options.build(record) : null;
    if (url && built) writeEdgeCache(url, { [options.field]: built, version, epoch }, options.ttlSeconds, options.waitUntil);
    return { record };
  };
}

export type VideoCardReader = (video: Pick<DiscoveryVideo, 'id' | 'indexVersion'>) => Promise<VideoCard | null>;

/**
 * Reads the card of a video that is listed now, or null (gone, not public, unreadable). `epochs` must be
 * read in this request; give a video's `indexVersion` for its kept card to be used.
 */
export function videoCardReader(options: KeptVideoOptions): VideoCardReader {
  const build = (video: DiscoveryVideo) => (isDiscoverable(video) ? videoCard(video) : null);
  const read = keptVideoReader({ ...options, name: 'video-card/v1', field: 'card', ttlSeconds: VIDEO_CARD_TTL_SECONDS, logLevel: 'warn', build });
  return async (video) => {
    // An unreadable video is left out; the repository logs it
    const found = await read(video).catch(() => ({ record: null }));
    return 'kept' in found ? found.kept : found.record && build(found.record);
  };
}
