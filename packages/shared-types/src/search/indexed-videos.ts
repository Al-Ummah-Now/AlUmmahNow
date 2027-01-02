import { isInternalVideoKey } from '../video-visibility';
import { MessageType } from '../queue';
import { syncOwnershipSafely } from './ownership';
import { r2Version, type SearchDb, type SearchIndexSyncPayload } from './store';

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
  logger: { warn(message: string, meta?: unknown): void; error(message: string, meta?: unknown): void };
}

/**
 * Every write of a video record through the returned env moves `content_ownership.source_version` to the version of that
 * write. What is kept of a video (lists, a playlist's items) is used only while its version is the row's, so a writer
 * that leaves the row behind leaves an old answer standing. Applied once where a Worker's events come in, so that no
 * function that writes has to remember it; api-videos does the same and more (lib/search/sync.ts withSearchSync).
 * `pnpm check:video-writers` fails for a Worker that binds the bucket without it.
 *
 * The write itself never fails for the index: a failed index write is recorded in index_repairs, else queued.
 * The search document is the writer's own (only some writes change it).
 */
export function withIndexedVideos<E>(env: E, options: IndexedVideosOptions): E {
  if (!env || typeof env !== 'object') return env;
  const { videos, SEARCH_DB: db } = env as { videos?: WritableBucket; SEARCH_DB?: SearchDb };
  if (!db || typeof videos?.put !== 'function') return env;
  const sync = (id: string, record: unknown, version: number) => indexVideoWrite(db, id, record, version, options);
  const wrapped = new Proxy(videos, {
    get(target, prop) {
      if (prop === 'put') return async (key: string, value: unknown, putOptions?: unknown) => {
        const written = await target.put(key, value, putOptions);
        const id = videoIdOf(key);
        // null: the write's own condition failed, nothing was stored
        if (id && written !== null) await sync(id, await recordOf(target, key, value), r2Version(written as { uploaded?: Date }) ?? Date.now());
        return written;
      };
      if (prop === 'delete') return async (keys: string | string[]) => {
        await target.delete(keys);
        const version = Date.now();
        for (const key of Array.isArray(keys) ? keys : [keys]) {
          const id = videoIdOf(key);
          if (id) await sync(id, null, version);
        }
      };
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

async function indexVideoWrite(db: SearchDb, id: string, record: unknown, version: number, { queue, logger }: IndexedVideosOptions): Promise<void> {
  // Not a record (never written by our code): null would say that the video was deleted
  if (record === undefined) return logger.warn('[VideoWrites] Stored video cannot be read; its index row stays', { videoId: id });
  const result = await syncOwnershipSafely(db, 'video', id, record, Date.now(), version);
  if (result.ok) return;
  if (result.queued) return logger.warn('[VideoWrites] Index write failed; video queued for repair', { videoId: id, error: result.error });
  try {
    if (!queue) throw new Error('no queue is bound');
    const payload: SearchIndexSyncPayload = { entity: 'video', id, object: record, version };
    await queue.send({ id: crypto.randomUUID(), type: MessageType.SearchIndexSync, payload, timestamp: Date.now() });
    logger.warn('[VideoWrites] Index write failed; queued for the processor', { videoId: id, error: result.error });
  } catch (error) {
    logger.error('[VideoWrites] Index write lost; the next reconcile pass rewrites it', { alert: 'index_write_lost', videoId: id, error: result.error, sendError: error instanceof Error ? error.message : String(error) });
  }
}
