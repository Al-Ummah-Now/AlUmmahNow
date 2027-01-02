import { isInternalVideoKey } from '../video-visibility';
import { MessageType } from '../queue';
import { kidsCheckNeedsActionKey } from '../kids-check';
import { resolveNeedsAction, type ErrorReporterEnv } from '../error-reporting/worker';
import { loadVideoCategories } from '../video-categories';
import { syncOwnershipSafely } from './ownership';
import { recordIndexRepair } from './repairs';
import { r2Version, syncSearchDocument, type SearchDb, type SearchIndexReadPayload, type SearchIndexSyncPayload } from './store';

/** Keys of the videos bucket that hold a video's record (not `likes/…`, `index:…`, `livestream:…`). */
const videoIdOf = (key: string): string | null => (key && !key.includes('/') && !key.includes(':') && !isInternalVideoKey(key) ? key : null);

interface WritableBucket {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: unknown, options?: unknown): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
}

export interface IndexedVideosOptions {
  /** The processor's queue: takes the index write when D1 refuses both it and its repair record. */
  queue?: { send(message: unknown): Promise<unknown> } | undefined;
  /** Finishes a write, index rows included, when whoever asked for it is gone. */
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
  logger: { warn(message: string, meta?: unknown): void; error(message: string, meta?: unknown): void };
}

/**
 * Every write of a video record through the returned env moves `content_ownership.source_version` to the version of that
 * write. What is kept of a video (lists, a playlist's items) is used only while its version is the row's, so a writer
 * that leaves the row behind leaves an old answer standing. Applied once where a Worker's events come in, so that no
 * function that writes has to remember it; api-videos does the same and more (lib/search/sync.ts withSearchSync).
 * `pnpm check:video-writers` fails for a Worker that binds the bucket without it.
 *
 * The search document gets the same version: Home trusts the index only while both agree (lib/ranking/homeCache.ts).
 * The write itself never fails for the index: a failed index write is recorded in index_repairs, else queued.
 */
export function withIndexedVideos<E>(env: E, options: IndexedVideosOptions): E {
  if (!env || typeof env !== 'object') return env;
  const { videos, SEARCH_DB: db } = env as { videos?: WritableBucket; SEARCH_DB?: SearchDb };
  if (!db || typeof videos?.put !== 'function') return env;
  const sync = (id: string, record: unknown, version: number) => indexVideoWrite(db, env, id, record, version, options);
  // The write and its rows are one piece of work: a connection that closes between them would leave the rows behind
  const whole = <T>(work: Promise<T>): Promise<T> => {
    options.waitUntil?.(work.then(() => undefined, () => undefined));
    return work;
  };
  const wrapped = new Proxy(videos, {
    get(target, prop) {
      if (prop === 'put') return (key: string, value: unknown, putOptions?: unknown) => whole((async () => {
        const written = await target.put(key, value, putOptions);
        const id = videoIdOf(key);
        // null: the write's own condition failed, nothing was stored
        if (id && written !== null) await sync(id, await recordOf(target, key, value), r2Version(written as { uploaded?: Date }) ?? Date.now());
        return written;
      })());
      if (prop === 'delete') return (keys: string | string[]) => whole((async () => {
        await target.delete(keys);
        const version = Date.now();
        for (const key of Array.isArray(keys) ? keys : [keys]) {
          const id = videoIdOf(key);
          if (id) await sync(id, null, version);
        }
      })());
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...env, videos: wrapped };
}

/** The record as written; a body that is no text is read back. Undefined when it cannot be read. */
async function recordOf(bucket: WritableBucket, key: string, value: unknown): Promise<unknown> {
  try {
    return JSON.parse(typeof value === 'string' ? value : await (await bucket.get(key))!.text());
  } catch {
    return undefined;
  }
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The search document at the version of this write. Most writes here change nothing else of it. Null when it is written or its repair recorded, else the error. */
async function syncSearchSafely(db: SearchDb, env: object, id: string, record: unknown, version: number, { logger, waitUntil }: IndexedVideosOptions): Promise<string | null> {
  try {
    // The labels in the index text come from the list of categories
    await loadVideoCategories(db);
    await syncSearchDocument(db, 'video', id, record, { version, onFailedKidsCheckClosed: () => resolveNeedsAction(env as ErrorReporterEnv, waitUntil && { waitUntil }, [kidsCheckNeedsActionKey(id)]) });
    return null;
  } catch (error) {
    const failed = errorText(error);
    try {
      await recordIndexRepair(db, { entity: 'video', id, reason: 'search-write', error: failed });
      logger.warn('[VideoWrites] Search write failed; video queued for repair', { videoId: id, error: failed });
      return null;
    } catch {
      return failed;
    }
  }
}

async function indexVideoWrite(db: SearchDb, env: object, id: string, record: unknown, version: number, options: IndexedVideosOptions): Promise<void> {
  const { queue, logger } = options;
  // Not a record (never written by our code): null would say that the video was deleted
  if (record === undefined) return logger.warn('[VideoWrites] Stored video cannot be read; its index row stays', { videoId: id });
  const row = await syncOwnershipSafely(db, 'video', id, record, Date.now(), version);
  if (!row.ok && row.queued) logger.warn('[VideoWrites] Index write failed; video queued for repair', { videoId: id, error: row.error });
  const lost = row.ok || row.queued ? null : row.error;
  const error = await syncSearchSafely(db, env, id, record, version, options) ?? lost;
  if (error === null) return;
  try {
    if (!queue) throw new Error('no queue is bound');
    const payload: SearchIndexReadPayload | SearchIndexSyncPayload = record === null ? { entity: 'video', id, version } : { entity: 'video', readKey: id, version };
    await queue.send({ id: crypto.randomUUID(), type: MessageType.SearchIndexSync, payload, timestamp: Date.now() });
    logger.warn('[VideoWrites] Index write failed; queued for the processor', { videoId: id, error });
  } catch (sendError) {
    logger.error('[VideoWrites] Index write lost; the weekly reconcile pass rewrites it', { alert: 'index_write_lost', videoId: id, error, sendError: errorText(sendError) });
  }
}
