import { isInternalVideoKey, isVideoPubliclyVisible, type VideoVisibilityFields } from './video-visibility';

const PREFIX = 'discovery/visibility/v1/';
const PENDING = PREFIX + 'pending/';
const COMPLETED = PREFIX + 'epoch/';

interface MarkerBucket {
  put(key: string, value: string): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  list(options: { prefix: string; limit: number }): Promise<{ objects: { key: string; etag: string }[]; truncated: boolean }>;
}

// 256 epoch keys keep the metadata read independent of catalogue size.
function shard(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) & 255;
  return String(hash);
}

/** Read before the public R2 objects when building a snapshot, and again when serving it. */
export async function discoveryVisibilityEpochs(settings: MarkerBucket): Promise<(id: string) => string | null> {
  const page = await settings.list({ prefix: PREFIX, limit: 1000 });
  if (page.truncated) return () => null;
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
    return !videoKey(id) || pending.has(slot) ? null : epochs.get(slot) ?? '';
  };
}

interface VideoBucket {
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

const videoKey = (key: string) => !!key && !key.includes('/') && !isInternalVideoKey(key);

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
  // R2 returns null if a conditional put lost its race and never wrote.
  for (let start = 0; result !== null && start < slots.length; start += 16) {
    await Promise.all(slots.slice(start, start + 16).map(slot => settings.put(COMPLETED + slot, nonce)));
  }
  await settings.delete(pending);
  return result;
}

/**
 * api-videos (including review, processing and erasure) and admin-api (direct moderation)
 * share this write barrier. Publishing needs no invalidation: only a successfully checked
 * public body can seed a positive cache. Scheduler only publishes; counter/category writers
 * preserve the visibility fields with conditional puts.
 */
export function withDiscoveryVisibilityWrites<E>(env: E): E {
  if (!env || typeof env !== 'object') return env;
  const { videos, global_settings: settings } = env as { videos?: VideoBucket; global_settings?: MarkerBucket };
  if (!videos || !settings) return env;
  const wrapped = new Proxy(videos, {
    get(target, prop) {
      if (prop === 'put') return (id: string, value: unknown, options?: unknown) => {
        const write = () => target.put(id, value, options);
        return videoKey(id) && !publicWrite(id, value) ? withdraw(settings, [id], write) : write();
      };
      if (prop === 'delete') return (keys: string | string[]) =>
        withdraw(settings, [...new Set(Array.isArray(keys) ? keys : [keys])].filter(videoKey), () => target.delete(keys));
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...env, videos: wrapped };
}
