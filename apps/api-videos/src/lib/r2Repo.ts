import { IndexUnavailableError } from './search/index-unavailable';
import { isInternalVideoKey, isKeyRateRefusal, isTransientStorageError, keyRatePause, TransientStorageError, withStorageRetry } from '@al-ummah/shared-types';
import { logger } from './logger';


export interface PaginationResponse<T> {
  cursor: string;
  items: T[];
}

/**
 * Attempts before `updateObject` gives up on a key under constant contention. Writes that R2 refuses for the rate of the
 * key are counted apart (KEY_RATE_PAUSES_MS). What this holds: docs/architecture/SCALABILITY-AUDIT.md, "One busy record".
 */
export const DEFAULT_CAS_ATTEMPTS = 10;

/** Two more tries of a read, about 100 and 200 ms apart. Writes are not retried here: their outcome may be unknown. */
const READ_RETRY = { retries: 2, baseDelayMs: 100 };

/**
 * `updateObject({ retryTransientWrites: true })`: a conditional put that fails transiently (R2 10001 internal
 * error, 10043 unavailable) is tried again after about 200, 400 and 800 ms (jittered). It re-reads first, so a put
 * that did land is seen; only for `mutate`s that are idempotent on their own result. A put refused for the rate of the
 * key (10058) needs no such promise and is tried again for every caller.
 */
export const WRITE_RETRY = { retries: 3, baseDelayMs: 200 };

/**
 * What one request wrote last to one record, for `updateObject({ chain })`: the next write starts from it instead of
 * reading the record again. Its put still names that version, so a write by anyone else in between is never lost.
 */
export interface WriteChain {
  last?: { id: string; etag: string; body: string };
}

/** R2 precondition that only lets a put through when the key does not exist. */
export const CREATE_ONLY: R2Conditional = { etagDoesNotMatch: '*' };

/**
 * Thrown when `updateObject` lost every attempt to concurrent writers, or R2
 * kept refusing the write for the rate of the key (the change was not made). It is transient, so the API answers 503 with
 * Retry-After (error-handler.ts) and clients retry; the key stays out of the
 * message (it can name a user) and is logged from the property.
 */
export class ConcurrentUpdateError extends Error {
  readonly status = 503;
  readonly retryAfterSeconds = 1;
  constructor(readonly key: string, readonly attempts: number) {
    super(`Busy: concurrent updates, retry shortly (gave up after ${attempts} attempts)`);
    this.name = 'ConcurrentUpdateError';
  }
}

/**
 * For handlers that turn any failure into a 500: rethrows a lost write race (or an index that cannot be read) so
 * the global error handler answers 503 with Retry-After instead.
 */
export function rethrowBusy(error: unknown): void {
  if (error instanceof ConcurrentUpdateError || error instanceof IndexUnavailableError) throw error;
}

/** Full-jitter exponential backoff: up to 10, 20, 40 … 320 ms. */
export function casBackoff(attempt: number): Promise<void> {
  const ceiling = Math.min(10 * 2 ** (attempt - 1), 320);
  return new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * ceiling)));
}

/**
 * JSON records of a bucket, by key. Keys of the videos bucket that are not videos (isInternalVideoKey)
 * do not exist here: an id a caller sends never reads, changes or lists a live stream or an index as
 * if it were a video. NonVideoRepository is for the code that means those records.
 */
class R2Repository<T> {
  private bucket: R2Bucket;
  protected readonly nonVideos: boolean = false;

  constructor(bucket: R2Bucket) {
    this.bucket = bucket;
  }

  /** Not a record of this repository. */
  private foreign(id: string): boolean {
    return !this.nonVideos && isInternalVideoKey(id);
  }

  private refuseForeign(id: string): void {
    if (this.foreign(id)) throw new Error('Not a key this repository writes');
  }

  /** R2 metadata stored with a record on every write, for listings that need no read of it. None by default. */
  protected metadataOf(_data: T): Record<string, string> | undefined {
    return undefined;
  }

  private putOptions(data: T, onlyIf?: R2Conditional): R2PutOptions {
    const customMetadata = this.metadataOf(data);
    return { httpMetadata: { contentType: 'application/json' }, ...(customMetadata ? { customMetadata } : {}), ...(onlyIf ? { onlyIf } : {}) };
  }

  async listObjects(limit: number, cursor?: string, prefix?: string): Promise<PaginationResponse<T>> {
    const listResult = await this.bucket.list(prefix ? { limit, cursor, prefix } : { limit, cursor });

    if (!listResult.objects) {
      return {
        cursor: listResult.truncated ? listResult.cursor : '',
        items: [],
      }
    }

    const objects = await Promise.all(
      listResult.objects.map(async (object) => {
        if (!object.key) return null;
        // Records are top-level keys; under a path are files (web's share cards in the videos bucket), never read as records
        if (!prefix && object.key.includes('/')) return null;

        const bodyContent = await this.getObject(object.key);
        return bodyContent;
      })
    );

    return {
      cursor: listResult.truncated ? listResult.cursor : '',
      items: objects.filter((item) => item !== null) as T[],
    };
  }

  async getObject(id: string, options?: { logLevel?: 'warn'; onRead?: (object: R2Object) => void }): Promise<T | null> {
    if (this.foreign(id)) return null;
    try {
      // R2 sometimes fails a read that succeeds a moment later (10001): retried twice, then thrown
      const object = await withStorageRetry('get', () => this.bucket.get(id), READ_RETRY);

      // Check if object exists before trying to parse it
      if (!object) {
        return null;
      }

      try {
        const bodyContent = await object.json<T>();
        options?.onRead?.(object);
        return bodyContent;
      } catch (error) {
        (options?.logLevel === 'warn' ? logger.warn : logger.error)(`Failed to parse object ${id} as JSON:`, error);
        return null;
      }
    } catch (error) {
      (options?.logLevel === 'warn' ? logger.warn : logger.error)(`Failed to fetch object ${id} from R2 bucket:`, error);
      throw error;
    }
  }

  async putObject(id: string, data: T): Promise<void> {
    this.refuseForeign(id);
    await this.bucket.put(id, JSON.stringify(data), this.putOptions(data));
  }

  /**
   * Read-modify-write with optimistic concurrency: the write only succeeds if
   * the object is unchanged since it was read (R2 conditional put on the
   * etag), otherwise it re-reads and re-applies `mutate`. Concurrent updates
   * to one record (e.g. two viewers liking the same video) no longer drop
   * each other's change.
   *
   * Every writer of a key must go through here (or another conditional put):
   * one blind `putObject` on the same key overwrites the changes this
   * protects (docs/architecture/SCALABILITY-AUDIT.md).
   *
   * `mutate` may change the object in place and returns false to skip the
   * write (nothing to change). It can run several times, so it must only
   * change `data` (record outcomes in variables reset on each run). Resolves
   * to the stored object, or null when the object does not exist and no
   * `initial` value is given (with `initial`, a missing object is created
   * from it with a create-only put, so two first writers cannot overwrite
   * each other either).
   *
   * Between attempts it waits a short, growing, random delay so writers that
   * collided do not collide again. R2 takes one write a second of a key: a
   * write it refuses for that waits longer, about 5 s in all, and is then
   * answered like a lost race.
   *
   * `chain`: the first try starts from what this request wrote last (WriteChain), without a read. When someone else
   * wrote since, or `mutate` finds nothing to do there, the record is read and everything goes on as without it.
   */
  async updateObject(
    id: string,
    mutate: (data: T) => boolean | void,
    opts: { maxAttempts?: number; initial?: () => T; retryTransientWrites?: boolean; chain?: WriteChain } = {},
  ): Promise<T | null> {
    if (this.foreign(id)) return null;
    const { chain } = opts;
    const put = async (data: T, onlyIf: R2Conditional): Promise<R2Object | null> => {
      const body = JSON.stringify(data);
      const written = await this.bucket.put(id, body, this.putOptions(data, onlyIf));
      if (chain) chain.last = written?.etag ? { id, etag: written.etag, body } : undefined;
      return written;
    };
    let refusals = 0;
    /** True after the pause when R2 refused the put for the rate of the key: nothing was stored, so it is tried again. */
    const refusedForNow = async (error: unknown): Promise<boolean> => {
      if (!isKeyRateRefusal(error)) return false;
      logger.warn('[R2Repository] Write refused for the rate of its key', { id, refusal: ++refusals });
      if (!await keyRatePause(refusals)) throw new ConcurrentUpdateError(id, refusals);
      return true;
    };
    if (chain?.last?.id === id) {
      const { etag, body } = chain.last;
      // Whatever comes of this try, the version is used up
      chain.last = undefined;
      const data = JSON.parse(body) as T;
      if (mutate(data) !== false) {
        try {
          if (await put(data, { etagMatches: etag })) return data;
        } catch (error) {
          if (!await refusedForNow(error) && (!opts.retryTransientWrites || !isTransientStorageError(error))) throw error;
        }
      }
    }
    const maxAttempts = opts.maxAttempts ?? DEFAULT_CAS_ATTEMPTS;
    let transientWrites = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const object = await withStorageRetry('get', () => this.bucket.get(id), READ_RETRY);
      if (!object && !opts.initial) return null;
      const data = object ? await object.json<T>() : opts.initial!();
      if (mutate(data) === false) return data;
      let written: R2Object | null;
      try {
        written = await put(data, object ? { etagMatches: object.etag } : CREATE_ONLY);
      } catch (error) {
        if (await refusedForNow(error)) {
          // Not a lost race either
          attempt--;
          continue;
        }
        if (!opts.retryTransientWrites || !isTransientStorageError(error) || error instanceof TransientStorageError) throw error;
        if (transientWrites >= WRITE_RETRY.retries) throw new TransientStorageError('put', error, transientWrites + 1);
        logger.warn('[R2Repository] Write failed transiently, retrying', { id, attempt: transientWrites + 1, error: error instanceof Error ? error.message : String(error) });
        await new Promise((resolve) => setTimeout(resolve, WRITE_RETRY.baseDelayMs * 2 ** transientWrites * (0.5 + Math.random())));
        transientWrites++;
        // Not a lost race: the round does not count against maxAttempts
        attempt--;
        continue;
      }
      if (written) return data;
      logger.warn('[R2Repository] Concurrent update, retrying', { id, attempt });
      if (attempt < maxAttempts) await casBackoff(attempt);
    }
    throw new ConcurrentUpdateError(id, maxAttempts);
  }

  /**
   * One conditional write of data any later read can work out again (a playlist's stored automatic
   * order): when another writer got in between, this one is dropped, not retried. `mutate` as in
   * `updateObject`. Never for a change a person made: that must not be dropped. Resolves to whether
   * it was written.
   */
  async refreshObject(id: string, mutate: (data: T) => boolean | void): Promise<boolean> {
    if (this.foreign(id)) return false;
    const object = await withStorageRetry('get', () => this.bucket.get(id), READ_RETRY);
    if (!object) return false;
    const data = await object.json<T>();
    if (mutate(data) === false) return false;
    return (await this.bucket.put(id, JSON.stringify(data), this.putOptions(data, { etagMatches: object.etag }))) !== null;
  }

  /**
   * `updateObject` for handlers that validate the fresh object: `mutate`
   * returns `{ reject: value }` to stop without writing (e.g. the comment it
   * edits was deleted meanwhile), false to skip the write, or nothing to
   * write. Resolves to the stored object (null when missing) and the
   * rejection of the last attempt, if any.
   */
  async updateObjectOrReject<E>(
    id: string,
    mutate: (data: T) => { reject: E } | boolean | void,
    opts: { maxAttempts?: number; initial?: () => T } = {},
  ): Promise<{ data: T | null; rejected?: E }> {
    let rejection = undefined as { reject: E } | undefined;
    const data = await this.updateObject(id, (fresh) => {
      rejection = undefined;
      const outcome = mutate(fresh);
      if (outcome && typeof outcome === 'object') {
        rejection = outcome;
        return false;
      }
      return outcome as boolean | void;
    }, opts);
    return rejection ? { data, rejected: rejection.reject } : { data };
  }

  /**
   * Creates `id` only when it does not exist yet (R2 create-only put).
   * Resolves to true when this call created it, false when it already existed.
   */
  async createObject(id: string, data: T): Promise<boolean> {
    this.refuseForeign(id);
    const written = await this.bucket.put(id, JSON.stringify(data), this.putOptions(data, CREATE_ONLY));
    return written !== null;
  }

  async deleteObject(id: string): Promise<void> {
    this.refuseForeign(id);
    await this.bucket.delete(id);
  }
}

/** Every key of the bucket: live streams and section indexes in the videos bucket, and code that handles both kinds by key. */
export class NonVideoRepository<T> extends R2Repository<T> {
  protected override readonly nonVideos: boolean = true;
}

export default R2Repository;