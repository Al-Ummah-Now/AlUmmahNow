import { isInternalVideoKey, isVideoPubliclyVisible, type VideoVisibilityFields } from './video-visibility';

const PREFIX = 'discovery/visibility/v1/';
const PENDING = PREFIX + 'pending/';
const COMPLETED = PREFIX + 'epoch/';
const WRITERS = ['admin-api', 'api-videos'] as const;
const READY = PREFIX + 'ready/';
const DRAIN_MS = 2 * 60_000;
const INTENT_MAX_AGE_MS = 5 * 60_000;

interface MarkerObject {
  key: string;
  etag: string;
  uploaded?: Date;
  customMetadata?: Record<string, string>;
}

interface MarkerBucket {
  put(key: string, value: string, options?: { onlyIf?: { etagDoesNotMatch?: string; etagMatches?: string }; customMetadata?: Record<string, string> }): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  list(options: { prefix: string; limit: number; cursor?: string; include?: 'customMetadata'[] }): Promise<{ objects: MarkerObject[]; truncated: boolean; cursor?: string }>;
}

interface WriterSettings extends MarkerBucket {
  get(key: string): Promise<{ etag: string; text(): Promise<string> } | null>;
  head(key: string): Promise<MarkerObject | null>;
}

// 256 epoch keys keep the metadata read independent of catalogue size.
function shard(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) & 255;
  return String(hash);
}

/** Only primary scheduled handlers announce readiness. A 0%-traffic smoke request cannot enable it. */
export async function recordDiscoveryWriter(
  settings: WriterSettings, writer: typeof WRITERS[number], version?: string,
): Promise<void> {
  const target = await settings.get(PREFIX + 'target/' + writer);
  if (target && (!version || JSON.parse(await target.text()).version !== version)) return;
  const generation = target?.etag ?? 'local';
  const key = READY + writer;
  const ready = await settings.head(key);
  if (ready?.customMetadata?.generation === generation) return;
  await settings.put(key, crypto.randomUUID(), {
    onlyIf: ready ? { etagMatches: ready.etag } : { etagDoesNotMatch: '*' },
    customMetadata: { generation },
  });
}

/** Read before the public R2 objects when building a snapshot, and again when serving it. */
export async function discoveryVisibilityEpochs(settings: MarkerBucket): Promise<(id: string) => string | null> {
  const page = await settings.list({ prefix: PREFIX, limit: 1000, include: ['customMetadata'] });
  if (page.truncated) return () => null;
  const generations: string[] = [];
  const cutoff = Date.now() - DRAIN_MS;
  for (const writer of WRITERS) {
    const ready = page.objects.find(obj => obj.key === READY + writer);
    const target = page.objects.find(obj => obj.key === PREFIX + 'target/' + writer);
    if (!ready?.uploaded || ready.customMetadata?.generation !== (target?.etag ?? 'local')) return () => null;
    if (!(ready.uploaded.getTime() <= cutoff)) return () => null;
    generations.push(ready.etag);
  }
  // A legacy snapshot (or an edge card read during the drain) cannot attest to this generation.
  const generation = generations.join(':');
  const pending = new Set<string>();
  const epochs = new Map<string, string>();
  for (const { key, etag } of page.objects) {
    if (key.startsWith(PENDING)) {
      for (const slot of key.slice(PENDING.length, key.lastIndexOf('/')).split('-')) pending.add(slot);
    }
    if (key.startsWith(COMPLETED)) epochs.set(key.slice(COMPLETED.length), etag);
  }
  return (id) => {
    const slot = shard(id);
    return !videoKey(id) || pending.has(slot) ? null : generation + ':' + (epochs.get(slot) ?? '');
  };
}

interface VideoBucket {
  get?(key: string): Promise<{ etag: string; text(): Promise<string> } | null>;
  put(key: string, value: unknown, options?: unknown): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
}

function publicWrite(id: string, value: unknown): boolean {
  // Opaque bodies are withdrawn conservatively. Normal video records are written as JSON strings.
  if (typeof value !== 'string') return false;
  try {
    const video: VideoVisibilityFields | null = JSON.parse(value);
    return video?.id === id && isVideoPubliclyVisible(video);
  } catch { return false; }
}

/**
 * The condition under which writing `id` takes nothing from the public: that it replaces the very record read here, one
 * that was not public, or nothing at all. Such a write needs no marks. Null when that is not known.
 *
 * Why this is safe: only a public body is ever kept (snapshot, cards, lists), and a body stops being public only by a
 * marked write or a delete, which is always marked. So whatever was kept of an earlier public body is covered by the
 * mark of the write that ended it, which still stands if that write is under way or died. (Except a write that hangs for
 * longer than INTENT_MAX_AGE_MS and dies right after it lands: the repair has removed its mark by then.) A publish between the read
 * and the write changes the etag: the write is refused, and the marked one follows. An etag names a body, so the same
 * etag again is the same non-public body.
 */
async function nothingPublicReplaced(videos: VideoBucket, id: string, asked: unknown): Promise<{ etagMatches: string } | { etagDoesNotMatch: string } | null> {
  const { etagMatches, etagDoesNotMatch } = (asked ?? {}) as { etagMatches?: unknown; etagDoesNotMatch?: unknown };
  if (asked) {
    if (Object.keys(asked).length !== 1) return null;
    if (etagDoesNotMatch === '*') return { etagDoesNotMatch };
    if (typeof etagMatches !== 'string') return null;
  }
  if (!videos.get) return null;
  try {
    const current = await videos.get(id);
    if (!current) return asked ? null : { etagDoesNotMatch: '*' };
    if (!current.etag || (asked && etagMatches !== current.etag)) return null;
    const video: VideoVisibilityFields | null = JSON.parse(await current.text());
    return video && typeof video === 'object' && !isVideoPubliclyVisible(video) ? { etagMatches: current.etag } : null;
  } catch { return null; }
}

const videoKey = (key: string) => !!key && !key.includes('/') && !isInternalVideoKey(key);

async function advanceEpochs(settings: MarkerBucket, slots: string[]): Promise<void> {
  const nonce = crypto.randomUUID();
  for (let start = 0; start < slots.length; start += 16) {
    await Promise.all(slots.slice(start, start + 16).map(slot => settings.put(COMPLETED + slot, nonce)));
  }
}

/** An expired intent may represent a committed write. Retire it only after advancing every affected shard. */
export async function reconcileDiscoveryVisibility(settings: MarkerBucket, now = Date.now()): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await settings.list({ prefix: PENDING, limit: 1000, cursor });
    const stale = page.objects.filter(obj => obj.uploaded && obj.uploaded.getTime() <= now - INTENT_MAX_AGE_MS);
    if (stale.length) {
      const slots = new Set(stale.flatMap(({ key }) => key.slice(PENDING.length, key.lastIndexOf('/')).split('-')));
      await advanceEpochs(settings, [...slots]);
      await settings.delete(stale.map(obj => obj.key));
    }
    if (!page.truncated) return;
    if (!page.cursor || page.cursor === cursor) throw new Error('Missing visibility intent list cursor');
    cursor = page.cursor;
  } while (cursor);
}

async function withdraw<T>(settings: MarkerBucket, ids: string[], write: () => Promise<T>): Promise<T> {
  if (!ids.length) return write();
  const nonce = crypto.randomUUID();
  const slots = [...new Set(ids.map(shard))];
  // Even a 1,000-key R2 batch delete fits in one intent (at most 256 decimal shard numbers).
  const pending = PENDING + slots.join('-') + '/' + nonce;
  // A separate intent per writer protects overlapping puts/deletes and snapshot builds
  // that read the old body while a withdrawal is in flight. An uncertain write stays pending.
  await settings.put(pending, '');
  const result = await write();
  try {
    // R2 returns null if a conditional put lost its race and never wrote.
    if (result !== null) await advanceEpochs(settings, slots);
    await settings.delete(pending);
  } catch (error) {
    // Preserve the committed result for inline ownership and queued search sync.
    // The scheduled reconciler will advance the epoch before removing the intent.
    console.warn('[Discovery] Visibility intent cleanup deferred', { pending, error: String(error) });
  }
  return result;
}

/**
 * api-videos (including review, processing and erasure) and admin-api (direct moderation)
 * share this write barrier. Publishing needs no invalidation: only a successfully checked
 * public body can seed a positive cache. Scheduler only publishes; counter, category and comment-hold
 * writers preserve the visibility fields with conditional puts. A writer that withdraws must come through here:
 * a later write of a record that is no longer public leaves no mark for it (nothingPublicReplaced).
 *
 * Both Workers judge a record by their own version's rule, and one may keep as public what the other takes for never
 * shown, and then replaces without a mark. So a change of the rule, in either direction, needs both on the same version:
 * release them together and roll them back together, never one alone.
 */
export function withDiscoveryVisibilityWrites<E>(env: E): E {
  if (!env || typeof env !== 'object') return env;
  const { videos, global_settings: settings } = env as { videos?: VideoBucket; global_settings?: MarkerBucket };
  if (!videos || !settings) return env;
  const wrapped = new Proxy(videos, {
    get(target, prop) {
      if (prop === 'put') return async (id: string, value: unknown, options?: { onlyIf?: unknown }) => {
        const write = () => target.put(id, value, options);
        if (!videoKey(id) || publicWrite(id, value)) return write();
        // An upload is written many times before it is public. Each used to end every kept card of its shard (2027-01-01).
        // Opaque bodies can be sent once only, so they are not tried.
        const onlyIf = typeof value === 'string' ? await nothingPublicReplaced(target, id, options?.onlyIf) : null;
        if (onlyIf) {
          const written = await target.put(id, value, { ...options, onlyIf });
          // Refused: the caller's own condition failed, or someone wrote since it was read here
          if (written !== null || options?.onlyIf) return written;
        }
        return withdraw(settings, [id], write);
      };
      if (prop === 'delete') return (keys: string | string[]) =>
        withdraw(settings, [...new Set(Array.isArray(keys) ? keys : [keys])].filter(videoKey), () => target.delete(keys));
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...env, videos: wrapped };
}
