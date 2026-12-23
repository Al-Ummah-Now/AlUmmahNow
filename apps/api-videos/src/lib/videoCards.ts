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
 * a card is out of date when an index write was lost (the daily reconcile pass rewrites the row).
 */
export const VIDEO_CARD_TTL_SECONDS = 6 * 60 * 60;

interface StoredCard {
  card: VideoCard;
  /** R2 `uploaded` time of the object the card was built from */
  version: number;
  /** The video's visibility epoch, read before that object */
  epoch: string;
}

export type VideoCardReader = (video: Pick<DiscoveryVideo, 'id' | 'indexVersion'>) => Promise<VideoCard | null>;

/**
 * Reads the card of a video that is listed now, or null (gone, not public, unreadable). `epochs` must be
 * read in this request; give a video's `indexVersion` for its kept card to be used.
 */
export function videoCardReader(options: {
  bucket: R2Bucket;
  requestUrl: string;
  epochs: Promise<(id: string) => string | null>;
  waitUntil: ((promise: Promise<unknown>) => void) | null;
}): VideoCardReader {
  const repo = new R2Repository<DiscoveryVideo>(options.bucket);
  return async ({ id, indexVersion }) => {
    const epoch = (await options.epochs)(id);
    const url = epoch === null ? null : edgeCacheUrl(options.requestUrl, `video-card/v1/${encodeURIComponent(id)}`);
    if (url && indexVersion) {
      const kept = await readEdgeCache<StoredCard>(url);
      if (kept && kept.epoch === epoch && kept.version >= indexVersion) return kept.card;
    }
    let version: number | undefined;
    // An unreadable video is left out; the repository logs it
    const video = await repo.getObject(id, { logLevel: 'warn', onRead: (object) => { version = r2Version(object); } }).catch(() => null);
    if (!isDiscoverable(video)) return null;
    const card = videoCard(video);
    if (url && version) writeEdgeCache(url, { card, version, epoch } satisfies Partial<StoredCard>, VIDEO_CARD_TTL_SECONDS, options.waitUntil);
    return card;
  };
}
