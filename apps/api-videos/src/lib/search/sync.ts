/**
 * Keeps the D1 search index in sync with R2 writes (Story 29.9).
 *
 * Instead of touching every endpoint that writes a video, channel, playlist or
 * community post, the Worker entry wraps those R2 bindings: after each
 * successful put/delete the affected index row is updated in the background
 * (ctx.waitUntil). Create, edit, delete, visibility and moderation changes
 * made through api-videos are therefore all covered, and writes that are not
 * indexable (likes/comments records, internal index objects) are ignored.
 *
 * Writes made by other workers reach the index through SearchIndexSync queue
 * messages (processor) and the daily reconciliation sweep (lib/search/backfill.ts).
 *
 * The ownership index (content_ownership, lib/search/ownership.ts) is updated
 * for videos and channels too, but inline before put/delete resolves, so a
 * client that creates a channel and immediately lists its channels sees it.
 *
 * A failed index write (ownership or search) never fails the request and
 * never marks a whole kind incomplete: the one object is recorded in
 * index_repairs and the repair job (lib/search/repairs.ts, admin-jobs queue,
 * backoff, Errors page with Retry) rewrites it from R2. Only when D1 refuses
 * that record too is the write handed to the processor queue (retries, DLQ).
 */

import { onVideoWritten } from '../media/r2-delivery';
import { onSuggestChannelChanged, onSuggestPlaylistWritten, onSuggestVideoRemoved, onSuggestVideoWritten } from '../playlistSuggest/store';
import { isSystemPlaylist } from '../library';
import { queueDuplicateScanForVideo } from '../duplicates/scan-job';
import {
  COMMUNITY_POST_KEY,
  postChannelIdFromKey,
  SearchDb,
  SearchEntityType,
  MessageType,
  SearchIndexReadPayload,
  SearchIndexSyncPayload,
  ownershipKindFor,
  recordIndexRepair,
  type IndexRepairEntity,
  type IndexRepairReason,
  CHANNEL_ACCESS_TABLE,
  channelMembersOf,
  isVideoReady,
  isVideoRemoved,
  liveChatChannel,
  liveChatOpenToAnyone,
  projectLiveMetadata,
  syncLiveMetadata,
  syncOwnership,
  r2Version,
  syncSearchDocument,
  isMadeForKids,
  sendDueKidsChecks,
  channelSubscriberCount,
  type SubscriberCountDb,
  transcriptTrackForKey,
  type TranscriptIndexSyncPayload,
} from '@al-ummah/shared-types';
import { closeKidsCheckItem } from '../kidsCheckItem';
import { logger } from '../logger';
import { syncCommentIndex } from '../admin/commentIndex';
import { reportIndexFailure, syncVideoCommentRows, type IndexEnv } from '../channelComments';
import { FOOTPRINT_BUCKETS, withFootprints } from '../privacy/footprints';
import { kickRepairJob, type RepairJobEnv } from './repairs';
import { kickLivePurge } from '../live/metadata';
import { indexedAccess, mustPurge, purgeStreamSessions, streamAccess } from '../live/access';
import { deleteEdgeCache } from '../edge-cache';
import { chatCacheUrl } from '../live/chat';
import { accessChangedFor, broadcast } from '../websocket-notify';
import { onAwaitedVideoReady, onHeldVideoRemoved } from '../live/premieres';
import { isInternalVideoKey } from '@al-ummah/shared-types';

/** R2 binding name → indexed entity type. */
export const SEARCH_BUCKETS: Readonly<Record<string, SearchEntityType>> = {
  videos: 'video',
  channels: 'channel',
  playlists: 'playlist',
  community_posts: 'post',
};

/**
 * Map an R2 key to the entity id it stores, or null when the key does not hold
 * an indexable entity (e.g. `likes/...`, `index:recent-videos`).
 */
export function searchIdForKey(type: SearchEntityType, key: string): string | null {
  if (!key) return null;
  if (type === 'post') {
    const match = COMMUNITY_POST_KEY.exec(key);
    return match && match[2] !== 'index' ? match[2] : null;
  }
  if (key.includes('/')) return null;
  if (type === 'video' && isInternalVideoKey(key)) return null;
  if (key.includes(':')) return null;
  return key;
}

function decodeValue(value: unknown): unknown | undefined {
  try {
    if (typeof value === 'string') return JSON.parse(value);
    if (value instanceof ArrayBuffer) return JSON.parse(new TextDecoder().decode(value));
    if (ArrayBuffer.isView(value)) {
      return JSON.parse(new TextDecoder().decode(value as ArrayBufferView));
    }
  } catch {
    return null;
  }
  return undefined;
}

type ObjectSource = () => Promise<unknown>;

/** Queue producer binding (the processor applies SearchIndexSync messages, with retries). */
type QueueBinding = { send(message: unknown): Promise<unknown> };

/** What a failed index write needs to be repaired later. */
interface RepairContext {
  db: SearchDb;
  /** env.queue: the processor's queue, used only when D1 refuses the repair record */
  producer?: QueueBinding;
  /** ADMIN_JOBS_QUEUE + SEARCH_DB: starts the repair job */
  jobs: RepairJobEnv;
  waitUntil: (promise: Promise<unknown>) => void;
}

/**
 * Hand one object whose index write failed to the repair path. Recorded in
 * index_repairs (the repair job re-reads it from R2 and rewrites both
 * indexes); when D1 refuses that record, sent to the processor as a
 * SearchIndexSync message (queue retries, then DLQ on the Errors page). When
 * both fail the write is logged as lost: the weekly reconcile pass rewrites it.
 * The kind is never marked incomplete.
 */
export async function repairLater(
  ctx: RepairContext,
  input: { entity: IndexRepairEntity; id: string; key?: string; reason: IndexRepairReason; error: string; object?: unknown; version?: number },
): Promise<'recorded' | 'queued' | 'lost'> {
  try {
    await recordIndexRepair(ctx.db, { entity: input.entity, id: input.id, key: input.key, reason: input.reason, error: input.error });
    ctx.waitUntil(kickRepairJob(ctx.jobs).catch(error => logger.warn('[SearchSync] Could not start the repair job', { error: error instanceof Error ? error.message : String(error) })));
    logger.warn('[SearchSync] Index write failed; object queued for repair', { entity: input.entity, id: input.id, reason: input.reason, error: input.error });
    return 'recorded';
  } catch (recordError) {
    // The processor syncs search entities; profiles and live streams are rewritten by the repair job only
    // and without the object (it could not be read) only a video is sent: null would say that it was deleted
    if (ctx.producer && input.entity !== 'profile' && input.entity !== 'stream' && (input.entity === 'video' || input.object !== undefined)) {
      try {
        // A video's record can be too long for a message: the processor reads it
        const payload: SearchIndexSyncPayload | SearchIndexReadPayload = input.entity === 'video' && input.object !== null ? { entity: 'video', readKey: input.id, version: input.version ?? Date.now() } : { entity: input.entity, id: input.id, object: input.object, version: input.version };
        await ctx.producer.send({ id: crypto.randomUUID(), type: MessageType.SearchIndexSync, payload, timestamp: Date.now() });
        logger.warn('[SearchSync] Index write failed; queued for the processor', { entity: input.entity, id: input.id, error: input.error });
        return 'queued';
      } catch (sendError) {
        logger.warn('[SearchSync] Could not queue the index write', { entity: input.entity, id: input.id, error: sendError instanceof Error ? sendError.message : String(sendError) });
      }
    }
    logger.error('[SearchSync] Index write lost; the weekly reconcile pass rewrites it', {
      alert: 'index_write_lost',
      entity: input.entity,
      id: input.id,
      error: input.error,
      recordError: recordError instanceof Error ? recordError.message : String(recordError),
    });
    return 'lost';
  }
}

/**
 * Per-request coordinator: serialises updates per key so the last write wins
 * even when one request writes the same object several times.
 */
export class SearchSyncQueue {
  private chains = new Map<string, Promise<void>>();

  /** `repair`: where a failed write goes (index_repairs); `counts`: NOTIFICATIONS_DB, for channels' live subscriber count (#1633); `kids`: MODERATION_QUEUE, for the kids check */
  constructor(private db: SearchDb, private waitUntil: (promise: Promise<unknown>) => void, private repair?: RepairContext, private counts?: SubscriberCountDb, private kids?: QueueBinding) {}

  /** `version`: R2 `uploaded` time of the written object, or the delete time (PR-8 order guard). */
  enqueue(type: SearchEntityType, id: string, source: ObjectSource, version: number = Date.now(), key: string = id): void {
    const chainKey = `${type}:${id}`;
    const previous = this.chains.get(chainKey) ?? Promise.resolve();
    const next = previous.then(async () => {
      let object: unknown;
      try {
        object = await source();
        if (object && typeof object === 'object' && 'id' in object && (object as { id: unknown }).id !== id) {
          // Not the entity record for this id (some other JSON stored under an entity-like key).
          return;
        }
        // A channel carries its live subscriber count (D1), never the frozen one on the R2 object (#1633)
        const subscribers = type === 'channel' && object ? await channelSubscriberCount(this.counts, id).catch(() => undefined) : undefined;
        const result = await syncSearchDocument(this.db, type, id, object ?? null, { version, ...(subscribers !== undefined ? { subscribers } : {}), ...(type === 'post' ? { channelIdFromKey: postChannelIdFromKey(key) } : {}), onFailedKidsCheckClosed: () => closeKidsCheckItem(this.repair?.jobs ?? {}, id, this.waitUntil) });
        logger.debug('[SearchSync] Index updated', { type, id, result });
        // The sync opened a kids check when the video is for kids and its content is new (search/kids-checks.ts).
        // Not sent now, the next minute's cron sends it (index.ts).
        if (type === 'video' && this.kids && isMadeForKids(object as never)) {
          await sendDueKidsChecks(this.db, this.kids, { videoId: id }).catch(error => logger.warn('[SearchSync] Kids check not queued yet', { id, error: error instanceof Error ? error.message : String(error) }));
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (!this.repair) {
          logger.warn('[SearchSync] Failed to update search index', { type, id, error: reason });
          return;
        }
        // One object, retried by the repair job (SCALABILITY-AUDIT follow-up #12): never only logged
        await repairLater(this.repair, { entity: type, id, key, reason: 'search-write', error: reason, object, version });
      }
    });
    this.chains.set(chainKey, next);
    this.waitUntil(next);
  }
}

/** A channel's roles as indexed before a write (a primary key range; a team is at most 50 people). */
async function channelTeam(db: SearchDb, channelId: string): Promise<Map<string, string> | null> {
  try {
    const { results } = await db.prepare(`SELECT user_id, role FROM ${CHANNEL_ACCESS_TABLE} WHERE channel_id = ?`).bind(channelId).all<{ user_id: string; role: string }>();
    return new Map((results ?? []).map(r => [r.user_id, r.role]));
  } catch {
    return null;
  }
}

/**
 * Write the ownership row inline. A failed write is repaired per object
 * (repairLater) instead of marking the whole index incomplete, which sent
 * every reader in every isolate to bucket scans at once (SCALABILITY-AUDIT AV-16).
 */
async function syncOwnershipInline(ctx: RepairContext, type: SearchEntityType, id: string, object: unknown, version: number): Promise<void> {
  const kind = ownershipKindFor(type);
  if (!kind) return;
  try {
    const before = kind === 'channel' ? await channelTeam(ctx.db, id) : null;
    await syncOwnership(ctx.db, kind, id, object, Date.now(), version);
    // Taken off the team, or given a lesser role: their open sockets leave the live chats they read through it
    if (before?.size) {
      const after = new Map(object == null ? [] : channelMembersOf(object as never).map((m): [string, string] => [m.userId, m.role]));
      for (const [userId, role] of before) if (after.get(userId) !== role) ctx.waitUntil(accessChangedFor(ctx.jobs as never, userId));
    }
  } catch (error) {
    await repairLater(ctx, { entity: kind, id, reason: 'ownership-write', error: error instanceof Error ? error.message : String(error), object, version });
  }
}

/** Live stream records share the videos bucket (`livestream:<id>`); their ownership rows are kind 'stream'. */
const STREAM_KEY_PREFIX = 'livestream:';

function streamIdForKey(key: string): string | null {
  if (!key?.startsWith(STREAM_KEY_PREFIX)) return null;
  const id = key.slice(STREAM_KEY_PREFIX.length);
  return id && !id.includes('/') && !id.includes(':') ? id : null;
}

/**
 * Ownership row and upcoming-model row (live_stream_metadata, wiki E17) of one live stream (never
 * searchable). A failed write of either is repaired per object. A deleted stream's chat and reminders
 * are removed by a job.
 */
async function syncStreamInline(ctx: RepairContext, id: string, key: string, object: unknown, version: number): Promise<void> {
  try {
    const before = await indexedAccess(ctx.db, id);
    await syncOwnership(ctx.db, 'stream', id, object, Date.now(), version);
    await syncLiveMetadata(ctx.db, id, object, version);
    // Private, hidden, cancelled, deleted or chat off: whoever is on the realtime channel leaves it. Every
    // write of the record passes here, so no path (a suspension, an erasure) is missed
    const row = object == null ? null : projectLiveMetadata(id, object);
    if (!row || !liveChatOpenToAnyone(row)) {
      const cached = chatCacheUrl(ctx.jobs as never, id);
      if (cached) deleteEdgeCache(cached, ctx.waitUntil);
      ctx.waitUntil(broadcast(ctx.jobs as never, liveChatChannel(id), 'live_chat_closed', { streamId: id }));
    }
    // Its media leaves the CDN with it (lib/live/access.ts; the edge itself follows the record)
    const written = streamAccess(object && typeof object === 'object' ? object : null);
    if (mustPurge(before, written, await indexedAccess(ctx.db, id))) {
      // Refused: the repair job's next pass over this stream purges it, with its backoff
      ctx.waitUntil(purgeStreamSessions(ctx.jobs as never, id).catch(error => repairLater(ctx, { entity: 'stream', id, key, reason: 'ownership-write', error: error instanceof Error ? error.message : String(error) }).then(() => undefined)));
    }
    if (object == null) ctx.waitUntil(kickLivePurge(ctx.jobs).catch(error => logger.warn('[SearchSync] Could not start the live purge job', { error: error instanceof Error ? error.message : String(error) })));
  } catch (error) {
    await repairLater(ctx, { entity: 'stream', id, key, reason: 'ownership-write', error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * What a video's indexes are made from: the record without the marks a request leaves on it when it has announced a
 * result or queued a check. Nothing this file keeps in sync reads them.
 */
function indexedContent(video: unknown): string {
  const { processingAnnounced: _announced, reviewShadow: _shadow, review, ...rest } = video as Record<string, unknown> & { review?: Record<string, unknown> };
  if (!review || typeof review !== 'object') return JSON.stringify([rest, review]);
  const { scanQueuedAt: _queued, manifestKey: _manifest, ...state } = review;
  return JSON.stringify([rest, state]);
}

/**
 * The last video this request wrote and handed to the indexes. A write that follows it directly (its precondition
 * names that write's etag, so nobody wrote in between) and changes only such marks has nothing to index: a transcoder's
 * `ready` event writes its video three times, and each write cost about ten D1 round trips (production 2026-12-26).
 */
class LastIndexed {
  private last: { id: string; etag: string; content: string } | null = null;

  /** True when the indexes already have this content. */
  covers(id: string, video: unknown, written: R2Object, options: R2PutOptions | undefined): boolean {
    const content = indexedContent(video);
    const follows = (options?.onlyIf as R2Conditional | undefined)?.etagMatches;
    const same = !!follows && this.last?.id === id && this.last.etag === follows && this.last.content === content;
    this.last = written.etag ? { id, etag: written.etag, content } : null;
    return same;
  }

  forget(): void {
    this.last = null;
  }
}

function wrapBucket(
  bucket: R2Bucket,
  type: SearchEntityType,
  queue: SearchSyncQueue,
  ctx: RepairContext,
  onVideo?: (decoded: unknown) => Promise<void>,
  onVideoComments?: (id: string, decoded: unknown) => Promise<void>,
  onPremiereRemoved?: (decoded: unknown) => Promise<void>,
  /** After the response: an object of this bucket written (decoded) or deleted (null). */
  onChanged?: (id: string, decoded: unknown) => Promise<void>,
  onPremiereReady?: (decoded: unknown) => Promise<unknown>,
): R2Bucket {
  const { db, waitUntil } = ctx;
  const tracksOwnership = ownershipKindFor(type) !== null;
  const tracksStreams = type === 'video';
  // Admin comment list (lib/admin/commentIndex.ts): video comments mirrored in D1, after the response
  const tracksComments = type === 'video';
  const lastIndexed = type === 'video' ? new LastIndexed() : null;
  // The write and its rows are one piece of work: a connection that closes between them would leave the rows behind
  const whole = <T>(work: Promise<T>): Promise<T> => {
    waitUntil(work.then(() => undefined, () => undefined));
    return work;
  };
  return new Proxy(bucket, {
    get(target, prop) {
      if (prop === 'put') {
        return (key: string, value: unknown, options?: R2PutOptions) => whole((async () => {
          const result = await target.put(key, value as Parameters<R2Bucket['put']>[1], options);
          const streamId = tracksStreams && result !== null ? streamIdForKey(key) : null;
          if (streamId) {
            let decoded = decodeValue(value);
            if (decoded === undefined) {
              const stored = await target.get(key).catch(() => null);
              decoded = stored ? await stored.json().catch(() => null) : null;
            }
            await syncStreamInline(ctx, streamId, key, decoded, r2Version(result as { uploaded?: Date } | undefined) ?? Date.now());
            return result;
          }
          const id = searchIdForKey(type, key);
          // R2 returns null when an onlyIf precondition prevented the write.
          if (id && result !== null) {
            // When R2 stored this write: a later write always has a later time
            const version = r2Version(result as { uploaded?: Date } | undefined) ?? Date.now();
            let decoded = decodeValue(value);
            if (decoded === undefined && tracksOwnership) {
              // Streams/blobs cannot be re-read from the argument: read the stored object once for both indexes.
              try {
                const stored = await target.get(key);
                decoded = stored ? await stored.json().catch(() => null) : null;
              } catch (error) {
                // The ownership row of this one object is rewritten by the repair job
                await repairLater(ctx, { entity: ownershipKindFor(type)!, id, key, reason: 'reread', error: error instanceof Error ? error.message : String(error) });
              }
            }
            if (!decoded || typeof decoded !== 'object') lastIndexed?.forget();
            else if (lastIndexed?.covers(id, decoded, result as R2Object, options)) return result;
            if (tracksOwnership && decoded !== undefined) await syncOwnershipInline(ctx, type, id, decoded, version);
            if (tracksComments && decoded !== undefined) waitUntil(syncCommentIndex(db, id, decoded));
            // Studio's channel comment rows (lib/channelComments): inline, so the next list sees the change
            if (onVideoComments && decoded && typeof decoded === 'object') await onVideoComments(id, decoded);
            // R2 renditions follow the video's visibility (lib/media/r2-delivery.ts)
            if (type === 'video' && decoded && onVideo) waitUntil(onVideo(decoded));
            if (onChanged && decoded !== undefined) waitUntil(onChanged(id, decoded));
            // A removed video's premiere is off (lib/live/premieres.ts)
            if (type === 'video' && onPremiereRemoved && decoded && isVideoRemoved(decoded as never)) waitUntil(onPremiereRemoved(decoded));
            // Not while it is not ready: an upload writes its video many times
            if (type === 'video' && onPremiereReady && (decoded as { premiereHold?: { waiting?: boolean } } | null)?.premiereHold?.waiting && isVideoReady(decoded as never)) waitUntil(onPremiereReady(decoded));
            queue.enqueue(type, id, decoded !== undefined
              ? async () => decoded
              : async () => {
                const stored = await target.get(key);
                return stored ? stored.json() : null;
              }, version, key);
          }
          return result;
        })());
      }
      if (prop === 'delete') {
        return (keys: string | string[]) => whole((async () => {
          await target.delete(keys);
          lastIndexed?.forget();
          const version = Date.now();
          for (const key of Array.isArray(keys) ? keys : [keys]) {
            const streamId = tracksStreams ? streamIdForKey(key) : null;
            if (streamId) {
              await syncStreamInline(ctx, streamId, key, null, version);
              continue;
            }
            const id = searchIdForKey(type, key);
            if (!id) continue;
            if (tracksOwnership) await syncOwnershipInline(ctx, type, id, null, version);
            if (tracksComments) waitUntil(syncCommentIndex(db, id, null));
            if (onVideoComments) await onVideoComments(id, null);
            if (onChanged) waitUntil(onChanged(id, null));
            queue.enqueue(type, id, async () => null, version, key);
          }
        })());
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * The channel comments index (lib/channelComments) for a written video. Never
 * throws: a failure is reported and marks the channel for a rebuild.
 */
function channelCommentsSync(env: object, db: SearchDb, ctx: Pick<ExecutionContext, 'waitUntil'>) {
  return async (id: string, decoded: unknown): Promise<void> => {
    try {
      await syncVideoCommentRows(db, id, decoded);
    } catch (error) {
      const channelId = (decoded as { channelId?: unknown } | null)?.channelId;
      await reportIndexFailure(env as IndexEnv, ctx, error, { channelId: typeof channelId === 'string' ? channelId : null, targetKind: 'video', targetId: id });
    }
  };
}

/**
 * Profiles are not searchable, but the admin's user list reads them from the
 * ownership index (kind 'profile'), so their puts and deletes keep that row current.
 */
function wrapProfiles(bucket: R2Bucket, ctx: RepairContext): R2Bucket {
  const sync = async (id: string, object: unknown, version: number) => {
    try {
      await syncOwnership(ctx.db, 'profile', id, object, Date.now(), version);
    } catch (error) {
      // This profile's row is rewritten by the repair job; the other profiles' rows stay trusted
      await repairLater(ctx, { entity: 'profile', id, reason: 'ownership-write', error: error instanceof Error ? error.message : String(error) });
    }
  };
  const idFor = (key: string) => (key && !key.includes('/') && !key.includes(':') ? key : null);
  return new Proxy(bucket, {
    get(target, prop) {
      if (prop === 'put') {
        return async (key: string, value: unknown, options?: R2PutOptions) => {
          const result = await target.put(key, value as Parameters<R2Bucket['put']>[1], options);
          const id = idFor(key);
          if (id && result !== null) {
            let decoded = decodeValue(value);
            if (decoded === undefined) {
              const stored = await target.get(key).catch(() => null);
              decoded = stored ? await stored.json().catch(() => null) : null;
            }
            await sync(id, decoded, r2Version(result as { uploaded?: Date } | undefined) ?? Date.now());
          }
          return result;
        };
      }
      if (prop === 'delete') {
        return async (keys: string | string[]) => {
          await target.delete(keys);
          const version = Date.now();
          for (const key of Array.isArray(keys) ? keys : [keys]) {
            const id = idFor(key);
            if (id) await sync(id, null, version);
          }
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * Published caption tracks (`{videoId}/{language}.vtt`, `.creator.vtt`, `.machine.vtt` in the subtitles bucket): after a put or a
 * delete the processor rebuilds that track's transcript passages (MessageType.TranscriptIndexSync,
 * search/transcripts.ts) with the queue's retries. Drafts and other keys are ignored. The message
 * is sent after the write, outside the response: a send that fails is logged, and the next write
 * of the track queues it again.
 */
export function wrapSubtitles(bucket: R2Bucket, producer: QueueBinding | undefined, waitUntil: (p: Promise<unknown>) => void): R2Bucket {
  if (!producer) return bucket;
  const notify = (key: string, version: number) => {
    const track = transcriptTrackForKey(key);
    if (!track) return;
    const payload: TranscriptIndexSyncPayload = { ...track, version };
    waitUntil(
      producer.send({ id: crypto.randomUUID(), type: MessageType.TranscriptIndexSync, payload, timestamp: Date.now() }).catch((error) => {
        logger.warn('[SearchSync] Could not queue the transcript index update', { ...track, error: error instanceof Error ? error.message : String(error) });
      }),
    );
  };
  return new Proxy(bucket, {
    get(target, prop) {
      if (prop === 'put') {
        return async (key: string, value: unknown, options?: R2PutOptions) => {
          const result = await target.put(key, value as Parameters<R2Bucket['put']>[1], options);
          if (result !== null) notify(key, r2Version(result as { uploaded?: Date } | undefined) ?? Date.now());
          return result;
        };
      }
      if (prop === 'delete') {
        return async (keys: string | string[]) => {
          await target.delete(keys);
          const version = Date.now();
          for (const key of Array.isArray(keys) ? keys : [keys]) notify(key, version);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * Return a copy of the Worker env whose content buckets update the search index
 * after writes, and whose videos, channels, community, playlists and reports
 * buckets record privacy footprints (lib/privacy/footprints.ts) before a put
 * resolves. Returns env unchanged when SEARCH_DB is not bound.
 */
export function withSearchSync<E extends object>(env: E, ctx: Pick<ExecutionContext, 'waitUntil'>): E {
  const db = (env as { SEARCH_DB?: SearchDb }).SEARCH_DB;
  if (!db || !ctx?.waitUntil) return env;
  const repair: RepairContext = {
    db,
    producer: (env as { queue?: QueueBinding }).queue,
    jobs: env as unknown as RepairJobEnv,
    waitUntil: promise => ctx.waitUntil(promise),
  };
  const queue = new SearchSyncQueue(db, promise => ctx.waitUntil(promise), repair, (env as { NOTIFICATIONS_DB?: SubscriberCountDb }).NOTIFICATIONS_DB, (env as { MODERATION_QUEUE?: QueueBinding }).MODERATION_QUEUE);
  const wrapped: Record<string, unknown> = { ...(env as Record<string, unknown>) };
  // Privacy footprints (lib/privacy/footprints.ts): who each write names, so erasure needs no bucket scan
  for (const binding of FOOTPRINT_BUCKETS) {
    const bucket = wrapped[binding] as R2Bucket | undefined;
    if (bucket && typeof bucket.put === 'function') wrapped[binding] = withFootprints(bucket, binding, db);
  }
  for (const [binding, type] of Object.entries(SEARCH_BUCKETS)) {
    const bucket = wrapped[binding] as R2Bucket | undefined;
    if (bucket && typeof bucket.put === 'function') {
      // The hook gets the unwrapped env: its own writes need no search sync of their own
      const onVideo = type === 'video' ? async (decoded: unknown) => {
        await Promise.all([
          (env as { MEDIA?: unknown }).MEDIA ? onVideoWritten(env as never, decoded) : undefined,
          queueDuplicateScanForVideo(env as never, decoded),
          onSuggestVideoWritten(env as never, decoded),
        ]);
      } : undefined;
      const onVideoComments = type === 'video' ? channelCommentsSync(env, db, ctx) : undefined;
      // Writes the stream and the video: through a wrapper of their own, so both are indexed
      const onPremiereRemoved = type === 'video' ? (decoded: unknown) => onHeldVideoRemoved(withSearchSync(env, ctx) as never, decoded as never).catch(error => logger.warn('[Premiere] Not cancelled after its video was removed; the start check will', { error: error instanceof Error ? error.message : String(error) })) : undefined;
      const onPremiereReady = type === 'video' ? (decoded: unknown) => onAwaitedVideoReady(withSearchSync(env, ctx) as never, decoded as never).catch(error => logger.warn('[Premiere] Its video is ready but was not taken over; the start will', { error: error instanceof Error ? error.message : String(error) })) : undefined;
      // Suggested playlists (lib/playlistSuggest/store.ts): rows follow deletes, playlist changes and deleted channels
      const onChanged = type === 'video'
        ? async (id: string, decoded: unknown) => { 
          if (decoded !== null) return;
          await Promise.all([onSuggestVideoRemoved(env as never, id), onPremiereRemoved?.({ id })]);
        }
        : type === 'playlist'
          ? (id: string, decoded: unknown) => onSuggestPlaylistWritten(env as never, id, (decoded ?? null) as never, (p) => !isSystemPlaylist(p as never))
          : type === 'channel'
            ? (id: string, decoded: unknown) => onSuggestChannelChanged(env as never, id, (decoded ?? null) as never)
            : undefined;
      wrapped[binding] = wrapBucket(bucket, type, queue, repair, onVideo, onVideoComments, onPremiereRemoved, onChanged, onPremiereReady);
    }
  }
  const profiles = wrapped.profiles as R2Bucket | undefined;
  if (profiles && typeof profiles.put === 'function') wrapped.profiles = wrapProfiles(profiles, repair);
  const subtitles = wrapped.subtitles as R2Bucket | undefined;
  if (subtitles && typeof subtitles.put === 'function') wrapped.subtitles = wrapSubtitles(subtitles, (env as { queue?: QueueBinding }).queue, promise => ctx.waitUntil(promise));
  return wrapped as E;
}
