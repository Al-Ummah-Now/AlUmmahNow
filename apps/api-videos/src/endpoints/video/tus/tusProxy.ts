/**
 * TUS Protocol Proxy for Bunny.net
 *
 * This module implements a secure proxy for the TUS (Tus Resumable Upload) protocol
 * that forwards requests to Bunny.net while hiding the actual endpoint from clients.
 *
 * Architecture:
 * Client (tus-js-client) → API Proxy (this) → Bunny.net TUS Server
 *
 * Security Benefits:
 * - Bunny.net credentials never exposed to client
 * - Complete control over authentication and authorization
 * - Ability to add custom rate limiting and monitoring
 * - Can inject metadata and modify requests as needed
 */

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { configureLogging } from '@al-ummah/logger';
import { objectRunsForTenant, tenantObjectEnv } from '@al-ummah/tenancy/worker';
import { can, withDiscoveryVisibilityWrites, isTransientStorageError, requestIdOf, tenantMap } from '@al-ummah/shared-types';
import { breadcrumb, noteUpstream } from '@al-ummah/shared-types/error-trail';
import { roleOnRecord } from '../../../lib/channelAccess';
import { markExpectedRetry } from '../../../middleware/logging';
import { clearTusRetryTracker, recordTusTransientRetry, resetTusTransientRetries } from './retryTracker';
import { getAuthContext } from '../../../middleware/auth';
import { uploadedFile } from '../../../lib/uploads/same-file';
import { bunnyUploadMetadata, bunnyTusRequestHeaders, getTusSessionKey, parseTusMetadata, tusUploadIndexKey, type TusProxySession } from '../../../lib/bunny/tus';
import { BUNNY_TUS_ENDPOINT, bunnyLostUpload, bunnyUploadLocation, fetchBunnyUpload, isGoneStatus } from '../../../lib/bunny/tus-upload';
import { goOnInOwnStorage } from '../../../lib/uploads/bunny-lost';
import { withSearchSync } from '../../../lib/search/sync';
import { markUploadComplete, reopenStoppedUpload } from '../../../lib/uploads/lifecycle';
import { UPLOAD_SESSION_TTL_SECONDS } from '../../../lib/uploads/keep';
import { cameBack, forgetProgress, newPace, NOTE_EVERY_MS, noteProgress, noteRefused, STOP_OF, uploaderApp, type Pace } from '../../../lib/uploads/progress';
import { BunnyOffsetUnconfirmed, BunnyPartRefused, bunnyPartStore } from '../../../lib/media/bunny-tus-store';
import { storeArriving, type Arrival } from '../../../lib/media/store-arriving';
import { uploadsToBunny } from '../../../lib/media/ingest';
import { isUploadClosed, waitsForBunny, type BunnyCopyWait } from '../../../lib/media/source-changed';
import { deleteR2Upload, forgetParts, MAX_R2_PATCH_BYTES, newPartMemory, R2PartConflict, r2PartStore, r2UploadOffset, readParts, type PartMemory } from '../../../lib/media/r2-tus';
import type { VideoMediaProviders } from '@al-ummah/shared-types';
import R2Repository, { rethrowBusy } from '../../../lib/r2Repo';
import { Video as BusinessVideo } from '../../../lib/types';
import Queue, { MessageType } from '../../../lib/queue';
import { logger } from '../../../lib/logger';
import { apiError } from '../../../lib/api-error';

// TUS Protocol Constants
const TUS_VERSION = '1.0.0';
const TUS_EXTENSIONS = ['creation', 'creation-with-upload', 'termination', 'concatenation'];
/** Creates tried at Bunny for one client create, when Bunny does not have the upload it just created. */
const BUNNY_CREATE_ATTEMPTS = 3;

/**
 * How long a proxy upload session lives. It is written once (POST) and only
 * read afterwards, so a long life costs nothing; 1 hour made a big file (or a
 * bulk queue) outlive its session, and every later HEAD/PATCH got 404.
 */
export const TUS_UPLOAD_SESSION_TTL_SECONDS = UPLOAD_SESSION_TTL_SECONDS;

/** A gap longer than this between two requests is no sending time: the device was away. */
const LONGEST_PIECE_MS = 10 * 60_000;

/** Seconds a client should wait before retrying a transient failure. */
const RETRY_AFTER_SECONDS = 5;

// Upload metadata stored in KV for session management: written once by POST,
// then only read (SCALABILITY-AUDIT AV-24). `uploadOffset` is the offset at
// creation; the live offset is always Bunny's.
interface TusUploadSession {
  videoId: string;
  userId: string;
  bunnyUploadUrl?: string;
  /** 'r2': our own TUS target writes the bytes into the originals bucket (lib/media/r2-tus.ts) */
  target?: 'bunny' | 'r2';
  fileSize: number;
  uploadOffset: number;
  createdAt: string;
  expiresAt: string;
  metadata?: Record<string, string>;
  /** An admin's import: see TusProxySession.adminImport */
  adminImport?: true;
  /** The video's uploadRound when this upload was created */
  uploadRound?: number;
}

interface UploadRecord {
  userId?: string | null;
  channelId?: string | null;
  uploadStatus?: string;
  abandoned?: unknown;
  isDeleted?: boolean;
  media?: VideoMediaProviders;
  fileSize?: number;
  processingIssue?: unknown;
  uploadRound?: number;
  tusUpload?: VideoTusUpload;
  bunnyCopy?: BunnyCopyWait;
}

/** Whether an upload may go on: `gone` answers like an unknown upload, `closed` is 410 (the file is sent again in a new one), `unavailable` is retried. */
type LiveUpload = { kind: 'open'; record: UploadRecord } | { kind: 'gone' } | { kind: 'closed' } | { kind: 'unavailable' };

// The durable copy of the session on the video record (R2) lets HEAD and
// PATCH answer from Bunny while KV is unavailable or the KV entry is gone, and
// uploadResume hand the same Bunny upload back. Cleared on completion.
export type { VideoTusUpload } from '../../../lib/uploads/lifecycle';
import type { VideoTusUpload } from '../../../lib/uploads/lifecycle';

/**
 * Proxy upload ids are `<uploadKey>.<videoId>`: uploadKey is new for every
 * created upload (KV `tus:upload:<uploadKey>`), and the video id lets the proxy
 * find the durable copy of the session without KV. Older ids (the initiate
 * session id alone) still resolve through KV.
 */
export function buildTusUploadId(sessionId: string, videoId: string): string {
  return `${sessionId}.${videoId}`;
}

export function parseTusUploadId(uploadId: string): { sessionId: string; videoId?: string } | null {
  if (!/^[A-Za-z0-9-]{1,64}(\.[A-Za-z0-9-]{1,64})?$/.test(uploadId)) return null;
  const [sessionId, videoId] = uploadId.split('.');
  return { sessionId, videoId };
}

/**
 * Per-isolate cache of sessions already read. A miss (cold isolate, a new
 * Worker version after a deploy) only costs a KV read: nothing an upload needs
 * lives only in memory.
 */
const SESSION_CACHE_MAX = 500;
const SESSION_CACHE_MS = 10 * 60 * 1000;
const sessionCache = tenantMap<string, { session: TusUploadSession; at: number }>();

function cacheSession(sessionId: string, session: TusUploadSession): void {
  if (sessionCache.size >= SESSION_CACHE_MAX) {
    const oldest = sessionCache.keys().next().value;
    if (oldest !== undefined) sessionCache.delete(oldest);
  }
  sessionCache.set(sessionId, { session, at: Date.now() });
}

function cachedSession(sessionId: string): TusUploadSession | null {
  const hit = sessionCache.get(sessionId);
  if (!hit) return null;
  if (Date.now() - hit.at > SESSION_CACHE_MS) {
    sessionCache.delete(sessionId);
    return null;
  }
  return hit.session;
}

/** Test hook: forget every cached session and tracked retry window. */
export function clearTusSessionCache(): void {
  sessionCache.clear();
  clearTusRetryTracker();
}

export { clearTusRetryTracker };

type SessionLookup =
  | { kind: 'found'; session: TusUploadSession }
  /** `why`: where the session was looked for and what was there (categories only; for the server log, never the answer: #1957) */
  | { kind: 'missing'; why: string }
  | { kind: 'unavailable' };

/**
 * A transient failure (Bunny 5xx/429/408, a network error, KV or R2 unavailable):
 * the client must retry, never start the upload over.
 */
function isTransientUpstreamStatus(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

/**
 * Bunny 401/403 are credential/configuration failures, not transient blips:
 * still answer 503 + Retry-After so in-progress uploads can resume once fixed,
 * but report immediately to the Errors page rather than suppressing via transientRetry (#868).
 */
function isUpstreamAuthFailure(status: number): boolean {
  return status === 401 || status === 403;
}

/**
 * Internal headers carrying error-trail metadata from TusUploadGate (Durable Object,
 * where the Worker's AsyncLocalStorage trail is absent) back to `callGate()`, which
 * records them on the Worker trail and strips them before returning to the client (#868).
 */
const TUS_INTERNAL_CAUSE_HEADER = 'X-Tus-Retry-Cause';
const TUS_INTERNAL_UPSTREAM_STATUS_HEADER = 'X-Tus-Upstream-Status';
const TUS_INTERNAL_DETAIL_HEADER = 'X-Tus-Retry-Detail';

interface RetryTrailMeta {
  cause: string;
  upstreamStatus?: number;
  detail?: string;
}

/**
 * TUS Proxy Router
 * Handles all TUS protocol operations as a proxy to Bunny.net
 */
export class TusProxy {
  private env: any;
  private authContext: any;
  private insideGate: boolean;
  /** Where this upload's stored parts end, kept by its gate between two requests */
  private parts: PartMemory;
  /** How fast its pieces come, kept there too */
  private pace: Pace;

  constructor(env: any, authContext: any, insideGate = false, parts = newPartMemory(), pace = newPace()) {
    this.parts = parts;
    this.pace = pace;
    this.env = env;
    this.authContext = authContext;
    this.insideGate = insideGate;
  }

  /**
   * Get KV namespace for TUS sessions
   */
  private getSessionStore() {
    return this.env.TUS_SESSIONS;
  }

  /**
   * Generate session key for KV storage
   */
  private getSessionKey(sessionId: string): string {
    return `tus:upload:${sessionId}`;
  }

  /**
   * Create Bunny.net authorization headers (a fresh signature per request, so
   * nothing signed at initiate time can expire under a long upload), for the Bunny video the record names now.
   */
  private async createBunnyHeaders(videoId: string, record: UploadRecord): Promise<Record<string, string>> {
    return bunnyTusRequestHeaders(this.env, videoId, record as never);
  }

  /** 503 + Retry-After: tus-js-client retries PATCH/POST on any 5xx. */
  retryLater(message: string, expected = false, trail?: RetryTrailMeta): Response {
    const internalHeaders: Record<string, string> = {};
    if (this.insideGate && !expected && trail) {
      internalHeaders[TUS_INTERNAL_CAUSE_HEADER] = trail.cause;
      if (trail.upstreamStatus !== undefined) {
        internalHeaders[TUS_INTERNAL_UPSTREAM_STATUS_HEADER] = String(trail.upstreamStatus);
      }
      if (trail.detail) {
        internalHeaders[TUS_INTERNAL_DETAIL_HEADER] = trail.detail;
      }
    }
    return new Response(JSON.stringify({ error: message, retryable: true }), {
      status: 503,
      headers: {
        'Content-Type': 'application/json',
        'Retry-After': String(RETRY_AFTER_SECONDS),
        ...(expected ? { 'X-Error-Expected': 'busy' } : {}),
        ...internalHeaders,
        'Tus-Resumable': TUS_VERSION,
        'Cache-Control': 'no-store',
      },
    });
  }

  /**
   * Designed-retry 503 + Retry-After (#868): single transient failures log a warning
   * with the underlying cause and carry X-Error-Expected so the error reporter does not
   * file an Errors-page entry. Escalates to a reported error once an upload hits repeated
   * consecutive retries or the global transient retry rate crosses the outage threshold.
   */
  private transientRetry(
    c: Context,
    retryKey: string,
    message: string,
    cause: string,
    detail: Record<string, unknown> = {},
    upstreamStatus?: number,
  ): Response {
    const decision = recordTusTransientRetry(retryKey);
    if (!decision.escalate) {
      markExpectedRetry(c);
      logger.warn('[TUS Proxy] Transient failure; client retries', {
        cause,
        retryCount: decision.count,
        ...detail,
      });
      return this.retryLater(message, true);
    }
    const crumb = `${cause} (${decision.reason}: ${decision.count}/${decision.globalCount})`;
    noteUpstream(cause, upstreamStatus);
    breadcrumb('tus-retry', crumb);
    logger.error('[TUS Proxy] Repeated transient failures; escalating', {
      cause,
      escalationReason: decision.reason,
      retryCount: decision.count,
      globalRetryCount: decision.globalCount,
      ...detail,
    });
    return this.retryLater(message, false, { cause, upstreamStatus, detail: crumb });
  }

  /**
   * 423 + Retry-After for HEAD. tus-js-client treats any other non-2xx HEAD
   * answer as "upload gone" and creates a NEW upload from byte 0; a 423 is the
   * one status it retries (same upload URL, same offset).
   */
  headRetryLater(): Response {
    return new Response(null, {
      status: 423,
      headers: {
        'Retry-After': String(RETRY_AFTER_SECONDS),
        'Tus-Resumable': TUS_VERSION,
        'Cache-Control': 'no-store',
      },
    });
  }

  /**
   * Find the session for a proxy upload id: isolate cache, then KV, then the
   * durable copy on the video record. `unavailable` when a store failed and
   * nothing was found, so callers answer "retry" instead of "gone".
   */
  private async resolveSession(uploadId: string): Promise<SessionLookup> {
    const parsed = parseTusUploadId(uploadId);
    if (!parsed) return { kind: 'missing', why: 'upload id is not session.video' };
    const { sessionId, videoId } = parsed;

    const cached = cachedSession(sessionId);
    if (cached && (!videoId || cached.videoId === videoId)) return { kind: 'found', session: cached };

    let storeFailed = false;
    // What each store held, for the server log of a PATCH that finds no session (#1957: a PATCH answered 404 right after its upload was created)
    let kvState = 'not read';
    let recordState = videoId ? 'not read' : 'no video id in the upload id';
    try {
      const raw = await this.getSessionStore().get(this.getSessionKey(sessionId));
      kvState = raw ? 'found' : 'empty';
      if (raw) {
        const session: TusUploadSession = JSON.parse(raw);
        if (!videoId || session.videoId === videoId) {
          cacheSession(sessionId, session);
          return { kind: 'found', session };
        }
        kvState = 'for another video';
      }
    } catch (error) {
      storeFailed = true;
      kvState = 'failed';
      logger.warn('[TUS Proxy] KV session read failed, trying the video record', {
        uploadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    if (videoId) {
      try {
        // Read the bucket directly: R2Repository.getObject turns an R2 error
        // into "missing", and a missing session would restart the upload.
        const object = await this.env.videos.get(videoId);
        const video = object ? await object.json() as (z.infer<typeof BusinessVideo> & { tusUpload?: VideoTusUpload }) : null;
        const durable = video?.tusUpload;
        recordState = !video ? 'no video record' : !durable ? 'no session on the record' : durable.sessionId !== sessionId ? 'another session on the record' : !(durable.bunnyUploadUrl || durable.target === 'r2') ? 'session without a target' : 'found';
        if (video && durable && durable.sessionId === sessionId && (durable.bunnyUploadUrl || durable.target === 'r2')) {
          const session: TusUploadSession = {
            videoId,
            // The uploader: a channel member's upload is owned by the channel owner
            userId: video.uploadedBy ?? video.userId,
            bunnyUploadUrl: durable.bunnyUploadUrl,
            ...(durable.target === 'r2' ? { target: 'r2' as const } : {}),
            fileSize: durable.fileSize,
            uploadOffset: 0,
            createdAt: durable.createdAt,
            expiresAt: durable.createdAt,
            ...(durable.adminImport ? { adminImport: true as const } : {}),
            ...(durable.uploadRound ? { uploadRound: durable.uploadRound } : {}),
          };
          cacheSession(sessionId, session);
          return { kind: 'found', session };
        }
      } catch (error) {
        storeFailed = true;
        recordState = 'failed';
        logger.warn('[TUS Proxy] Video record read failed', {
          uploadId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return storeFailed ? { kind: 'unavailable' } : { kind: 'missing', why: `session store: ${kvState}; video record: ${recordState}` };
  }

  /**
   * Whether the upload may go on now, read again on every step: the video is still there and not
   * abandoned, and the uploader may upload to its channel today (lib/channelAccess.ts: the live
   * channel decides, so a channel that moved or a role that was taken away stops the upload). An
   * admin's import needs no role on the channel. A store that cannot be read is `unavailable`.
   */
  private async liveUpload(session: Pick<TusUploadSession, 'videoId' | 'userId' | 'adminImport' | 'metadata' | 'uploadRound'>): Promise<LiveUpload> {
    try {
      const object = await this.env.videos.get(session.videoId);
      if (!object) return { kind: 'gone' };
      const record = (await object.json()) as UploadRecord;
      if (record.abandoned || record.isDeleted) return { kind: 'gone' };
      if (can(await roleOnRecord(this.env, record, session.userId), 'video.upload') || (await this.isAdminImport(session))) {
        // Its bytes were not the file, it was refused as too long (uploads/too-long.ts), or it was opened again
        // since (uploads/placeholder.ts reuseFields)
        const closed = isUploadClosed(record) || (session.uploadRound ?? 0) !== (record.uploadRound ?? 0);
        return closed ? { kind: 'closed' } : { kind: 'open', record };
      }
      logger.info('[TUS Proxy] The uploader may not upload to this channel (any more)', { videoId: session.videoId, channelId: record.channelId });
      await noteRefused(this.env, session.videoId);
      return { kind: 'gone' };
    } catch (error) {
      logger.warn('[TUS Proxy] Video or channel record unavailable', { videoId: session.videoId, error: error instanceof Error ? error.message : String(error) });
      return { kind: 'unavailable' };
    }
  }

  /** Bunny lost this upload since its session was written: it goes on in our own target (lib/uploads/bunny-lost.ts). */
  private whereItGoes(session: TusUploadSession, uploadId: string, record: UploadRecord): TusUploadSession {
    const upload = record.tusUpload;
    if (session.target === 'r2' || upload?.target !== 'r2' || upload.sessionId !== parseTusUploadId(uploadId)?.sessionId) return session;
    return this.inOwnTarget(session, uploadId);
  }

  /** What the gate remembers is of the copy we kept beside Bunny, which can have a gap: its parts are listed once from here. */
  private inOwnTarget(session: TusUploadSession, uploadId: string): TusUploadSession {
    forgetParts(this.parts);
    const moved: TusUploadSession = { ...session, target: 'r2' };
    cacheSession(parseTusUploadId(uploadId)?.sessionId ?? uploadId, moved);
    return moved;
  }

  /** An admin's import: marked on the upload, or (uploads from before the mark) on the session it was created with. */
  private async isAdminImport(session: Pick<TusUploadSession, 'userId' | 'adminImport' | 'metadata'>): Promise<boolean> {
    if (session.adminImport) return true;
    const id = session.metadata?.tusSessionId;
    if (!id) return false;
    const raw = await this.getSessionStore().get(getTusSessionKey(id));
    const stored = raw ? (JSON.parse(raw) as Partial<TusProxySession>) : null;
    return stored?.adminImport === true && stored.userId === session.userId;
  }

  /**
   * Our own target holds the only copy of the bytes: they may change only while the upload is
   * unfinished (the same rule as POST).
   */
  private ownTargetFinished(record: UploadRecord): boolean {
    return !(record.uploadStatus === 'initiated' || record.uploadStatus === 'uploading' || !record.uploadStatus);
  }

  /** Our own target: the offset is what the originals bucket holds from byte 0. */
  private async headR2(session: TusUploadSession, uploadId: string): Promise<Response> {
    let offset: number;
    try {
      offset = await readParts(this.env, session.videoId, parseTusUploadId(uploadId)?.sessionId ?? uploadId, this.parts);
    } catch (error) {
      logger.warn('[TUS Proxy] Originals bucket unavailable on HEAD; client retries', { uploadId, error: error instanceof Error ? error.message : String(error) });
      return this.headRetryLater();
    }
    if (session.fileSize > 0 && offset >= session.fileSize) await this.markUploaded(session, uploadId);
    else await this.noteReturn(session, uploadId, offset);
    return new Response(null, {
      status: 200,
      headers: {
        'Upload-Offset': String(Math.min(offset, session.fileSize || offset)),
        'Upload-Length': String(session.fileSize),
        'Tus-Resumable': TUS_VERSION,
        'Cache-Control': 'no-store',
        'Access-Control-Expose-Headers': 'Upload-Offset, Upload-Length, Tus-Resumable',
      },
    });
  }

  /**
   * Writes down how far the upload came, for the admin and the 14-day rule. The edge hands a piece over whole, so its
   * time on the line runs from the end of the request before it to `began`.
   */
  private async note(c: Context, session: TusUploadSession, uploadId: string, from: number, began: number, arrival: Arrival): Promise<void> {
    const { pace } = this;
    const now = Date.now();
    const bytes = arrival.offset - from;
    const since = pace.clock ?? (from === 0 ? Date.parse(session.createdAt) : NaN);
    const ms = began - since;
    if (bytes > 0) pace.came = true;
    if (bytes > 0 && ms > 0 && ms <= LONGEST_PIECE_MS) {
      pace.bytes += bytes;
      pace.ms += ms;
    }
    const stopped = STOP_OF[arrival.end];
    if (!stopped && arrival.offset < session.fileSize && now - pace.notedAt < NOTE_EVERY_MS) return;
    const { came, bytes: timed, ms: took } = pace;
    Object.assign(pace, { notedAt: now, came: false, bytes: 0, ms: 0 });
    await noteProgress(this.env, {
      videoId: session.videoId, uploadKey: parseTusUploadId(uploadId)?.sessionId ?? uploadId, target: session.target === 'r2' ? 'r2' : 'bunny', fileSize: session.fileSize,
      stored: arrival.offset, came, bytes: timed, ms: took, stopped, ...uploaderApp(c.req.raw.headers),
    });
  }

  /** A client asks HEAD when it comes back to an upload: something stopped it since its last piece. */
  private async noteReturn(session: TusUploadSession, uploadId: string, stored: number): Promise<void> {
    if (stored >= session.fileSize) return;
    // The next piece is noted at once: it says that the upload goes on
    this.pace.notedAt = 0;
    await cameBack(this.env, { videoId: session.videoId, uploadKey: parseTusUploadId(uploadId)?.sessionId ?? uploadId, stored });
  }

  /** The body ended before all of it was here. HEAD answers what is stored and the client goes on from there. */
  private brokenOff(c: Context, uploadId: string, from: number, stored: number): Response {
    markExpectedRetry(c);
    logger.debug('[TUS Proxy] Chunk broke off', { uploadId, from, stored });
    resetTusTransientRetries(uploadId);
    return this.retryLater('Upload interrupted, ask for the offset and go on', true);
  }

  /** 409 with where the stored bytes end: the client resumes from there. */
  private offsetMismatch(stored: number): Response {
    return new Response(JSON.stringify({ error: 'Offset mismatch' }), { status: 409, headers: { 'Content-Type': 'application/json', 'Tus-Resumable': TUS_VERSION, 'Upload-Offset': String(stored) } });
  }

  /**
   * Our own target: a PATCH is stored in parts from its offset. The offset must be where the stored bytes
   * end (409 otherwise: the client asks HEAD and resumes); the length must be known (411).
   */
  private async patchR2(c: any, session: TusUploadSession, uploadId: string, record: UploadRecord, began: number): Promise<Response> {
    const uploadKey = parseTusUploadId(uploadId)?.sessionId ?? uploadId;
    const offsetHeader = c.req.header('Upload-Offset');
    const lengthHeader = c.req.header('Content-Length');
    if (!offsetHeader || !/^\d+$/.test(offsetHeader)) return c.json({ error: 'Upload-Offset is required' }, 400);
    if (!lengthHeader || !/^\d+$/.test(lengthHeader)) return c.json({ error: 'Content-Length is required' }, 411);
    const offset = parseInt(offsetHeader, 10);
    const length = parseInt(lengthHeader, 10);
    if (length > MAX_R2_PATCH_BYTES) return c.json({ error: 'Chunk too large' }, 413);
    if (!Number.isSafeInteger(offset) || length > session.fileSize - offset) return c.json({ error: 'Chunk goes past Upload-Length' }, 400);
    const body = c.req.raw.body as ReadableStream<Uint8Array> | null;
    if (!body && length > 0) return c.json({ error: 'No request body' }, 400);
    if (this.ownTargetFinished(record)) {
      // Failed before every byte arrived (its app gave up, or an older sweep did): this piece opens it again. When it
      // may not go on, not 409 "already completed", which a client can only ask HEAD about again, but 410: every
      // client opens it through initiate or resume. The bytes of a failed video that has them all never change.
      let reopened = false;
      if (record.uploadStatus === 'failed') {
        let stored: number;
        try {
          stored = await r2UploadOffset(this.env, session.videoId, uploadKey);
          reopened = stored < session.fileSize && (await reopenStoppedUpload(this.env, session.videoId, uploadKey));
        } catch (error) {
          return this.transientRetry(c, uploadId, 'Upload storage unavailable, retry', 'originals_store_unavailable', {
            uploadId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (!reopened && stored < session.fileSize) return c.json({ error: 'Upload stopped before it was complete: open it again to go on', code: 'upload_stopped' }, 410);
      }
      if (!reopened) return c.json({ error: 'Upload already completed' }, 409);
    }
    // The gate remembers where the last PATCH ended. After a resume or a new gate the parts are listed once
    try {
      if (offset > 0 && this.parts.end !== offset) {
        const stored = await readParts(this.env, session.videoId, uploadKey, this.parts);
        if (offset !== stored) return this.offsetMismatch(stored);
      }
    } catch (error) {
      return this.transientRetry(c, uploadId, 'Upload storage unavailable, retry', 'originals_store_unavailable', {
        uploadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (length > 0) {
      const arrival = await storeArriving({ body: body!, offset, length, room: length, store: r2PartStore(this.env, { videoId: session.videoId, uploadKey, memory: this.parts }) });
      await this.note(c, session, uploadId, offset, began, arrival);
      if (arrival.end === 'store_failed') {
        const { error } = arrival;
        const message = error instanceof Error ? error.message : String(error);
        // A part already at this offset (a repeated PATCH after it landed): where the stored bytes end now
        if (error instanceof R2PartConflict) {
          const stored = await r2UploadOffset(this.env, session.videoId, uploadKey).catch(() => null);
          if (stored !== null && stored > offset) return this.offsetMismatch(stored);
        }
        if (error instanceof R2PartConflict || /\(10058\)|Reduce your concurrent request rate for the same object/i.test(message)) {
          markExpectedRetry(c);
          logger.warn('[TUS Proxy] Chunk write contended; client retries', { uploadId, offset, length, error: message });
          return this.retryLater('Upload storage busy, retry', true);
        }
        logger.warn('[TUS Proxy] Could not store a chunk; client retries', { uploadId, offset: arrival.offset, length, error: message });
        return this.retryLater('Upload storage unavailable, retry');
      }
      if (arrival.end === 'overflow') return c.json({ error: 'Chunk is longer than its Content-Length' }, 400);
      if (arrival.end !== 'complete') return this.brokenOff(c, uploadId, offset, arrival.offset);
    }
    const newOffset = offset + length;
    if (newOffset >= session.fileSize && !(await this.markUploaded(session, uploadId))) return c.json({ error: 'Upload not found' }, 404);
    resetTusTransientRetries(uploadId);
    return new Response(null, {
      status: 204,
      headers: {
        'Upload-Offset': String(newOffset),
        'Tus-Resumable': TUS_VERSION,
        'Access-Control-Expose-Headers': 'Upload-Offset, Tus-Resumable',
      },
    });
  }

  /**
   * Every byte is stored (Bunny or our own target): lib/uploads/lifecycle.ts (idempotent, never
   * throws). Checked once more first: the channel can move while the last chunk is on its way. False
   * when the upload may not finish; when the stores cannot say, the next HEAD or the sweep marks it.
   */
  private async markUploaded(session: TusUploadSession, uploadId: string): Promise<boolean> {
    const live = await this.liveUpload(session);
    if (live.kind === 'gone' || live.kind === 'closed') return false;
    if (live.kind === 'unavailable') return true;
    await markUploadComplete(this.env, { videoId: session.videoId, userId: session.userId, fileSize: session.fileSize, uploadId, uploadKey: parseTusUploadId(uploadId)?.sessionId });
    return true;
  }

  /**
   * OPTIONS - Handle CORS preflight and TUS capabilities
   */
  async handleOptions(c: any): Promise<Response> {
    logger.debug('[TUS Proxy] OPTIONS request');

    return new Response(null, {
      status: 204,
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Tus-Version': TUS_VERSION,
        'Tus-Extension': TUS_EXTENSIONS.join(','),
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, HEAD, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Upload-Length, Upload-Offset, Tus-Resumable, Upload-Metadata, Upload-Defer-Length, Upload-Concat',
        'Access-Control-Max-Age': '86400',
        'Access-Control-Expose-Headers': 'Upload-Offset, Location, Tus-Resumable, Tus-Version, Tus-Max-Size, Tus-Extension, Upload-Length, Upload-Metadata, Retry-After',
      },
    });
  }

  /**
   * POST - Create new upload
   */
  async handlePost(c: any): Promise<Response> {
    const userId = this.authContext?.userId;
    if (!userId) {
      return c.json({ error: 'Authentication required' }, 401);
    }

    try {
      // Parse TUS headers
      const uploadLength = c.req.header('Upload-Length');
      const uploadMetadata = c.req.header('Upload-Metadata');

      logger.debug('[TUS Proxy] POST - Create upload', { userId, uploadLength });

      // Parse metadata (base64 encoded key-value pairs)
      const metadata = this.parseUploadMetadata(uploadMetadata || '');
      if (!metadata) return c.json({ error: 'Invalid Upload-Metadata' }, 400);
      const tusSessionId = metadata.tusSessionId;

      if (!tusSessionId || !/^[A-Za-z0-9-]{1,64}$/.test(tusSessionId)) {
        return c.json({ error: 'tusSessionId required in metadata' }, 400);
      }

      // Retrieve TUS session from KV (created during initiate or resume)
      const kv = this.getSessionStore();
      let sessionData: string | null;
      try {
        sessionData = await kv.get(`tus:session:${tusSessionId}`);
      } catch (error) {
        return this.transientRetry(c, `post:${tusSessionId}`, 'Session store unavailable, retry', 'kv_unavailable', {
          tusSessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      if (!sessionData) {
        // The client asks uploadResume for a new session for the same video.
        return c.json({ error: 'TUS session not found or expired' }, 404);
      }

      const storedSession = JSON.parse(sessionData);
      const videoId = storedSession.videoId;

      // Verify ownership
      if (storedSession.userId !== userId) {
        return c.json({ error: 'Unauthorized' }, 403);
      }

      // Only an unfinished video takes a new upload: a long-lived session
      // must not let anyone replace a finished video's content at Bunny.
      const adminImport = storedSession.adminImport === true;
      const uploadRound: number | undefined = storedSession.uploadRound;
      const live = await this.liveUpload({ videoId, userId, uploadRound, ...(adminImport ? { adminImport: true as const } : {}) });
      if (live.kind === 'unavailable') {
        return this.transientRetry(c, `post:${videoId}`, 'Video store unavailable, retry', 'video_store_unavailable', { videoId });
      }
      // Removed, abandoned by the upload reaper (deleted at Bunny), or on a channel the uploader may not upload to: gone
      if (live.kind === 'gone') return c.json({ error: 'Video not found' }, 404);
      if (live.kind === 'closed') return c.json({ error: 'Upload closed' }, 410);
      const declaredSize = live.record.fileSize;
      // Bunny takes the bytes only when it holds this video (lib/media/ingest.ts); otherwise our own target does
      const toBunny = uploadsToBunny(live.record);
      const videoStatus = live.record.uploadStatus;
      if (videoStatus === 'ready' || videoStatus === 'processing') {
        return c.json({ error: 'Upload already completed' }, 409);
      }

      // Every target needs the total size up front (#1429): a deferred length, even beside Upload-Length, is refused
      if (c.req.header('Upload-Defer-Length') !== undefined) {
        return c.json({ error: 'Upload-Defer-Length is not supported: send Upload-Length' }, 400);
      }
      const fileSize = uploadLength === undefined ? 0 : Number(uploadLength);
      if (uploadLength !== undefined && (!/^\d+$/.test(uploadLength) || !Number.isSafeInteger(fileSize) || fileSize <= 0)) {
        return c.json({ error: 'Invalid Upload-Length' }, 400);
      }
      // Every target needs the total size up front (#1429): it is what the plan's size limit checks, and a
      // deferred length would let the bytes run past it. Upload-Defer-Length is refused.
      if (fileSize === 0) {
        return c.json({ error: 'Upload-Length is required' }, 400);
      }
      // The file announced at initiate (the claim, the plan checks): the same size or nothing
      if (declaredSize && fileSize !== declaredSize) return c.json({ error: 'Upload-Length does not match the file started at initiate' }, 400);
      let bunnyUploadUrl = '';
      if (toBunny) {
        // Bunny can answer 201 for an upload it then does not have: every HEAD and PATCH on it is 404 for good
        // (about 1 create in 7 on 2026-12-14). Another create for the same video gives one that works.
        for (let attempt = 1; ; attempt++) {
          // Fresh Bunny signature: the one stored at initiate expires after an
          // hour, and a queued file in a bulk batch can start later than that.
          const requestHeaders: Record<string, string> = {
            ...(await this.createBunnyHeaders(videoId, live.record)),
            'Tus-Resumable': TUS_VERSION,
            'Upload-Metadata': bunnyUploadMetadata(metadata),
          };

          requestHeaders['Upload-Length'] = String(fileSize);

          let bunnyResponse: Response;
          try {
            bunnyResponse = await fetchBunnyUpload(BUNNY_TUS_ENDPOINT, {
              method: 'POST',
              headers: requestHeaders,
            });
          } catch (error) {
            return this.transientRetry(c, `post:${videoId}`, 'Upload service unreachable, retry', 'bunny_network', {
              videoId,
              error: error instanceof Error ? error.message : String(error),
            });
          }

          if (!bunnyResponse.ok) {
            let errorBody: string | null = null;
            try {
              errorBody = await bunnyResponse.text();
            } catch {
              // Ignore if can't read body
            }

            if (isTransientUpstreamStatus(bunnyResponse.status)) {
              return this.transientRetry(c, `post:${videoId}`, 'Upload service busy, retry', 'bunny_http', {
                status: bunnyResponse.status,
                statusText: bunnyResponse.statusText,
                videoId,
              }, bunnyResponse.status);
            }
            if (isUpstreamAuthFailure(bunnyResponse.status)) {
              const detail = `bunny_http (auth_failure: ${bunnyResponse.status})`;
              noteUpstream('bunny_http', bunnyResponse.status);
              breadcrumb('tus-retry', detail);
              logger.error('[TUS Proxy] Bunny.net POST rejected credentials', {
                status: bunnyResponse.status,
                statusText: bunnyResponse.statusText,
                responseBody: errorBody,
                videoId,
              });
              return this.retryLater('Upload service unavailable, retry', false, {
                cause: 'bunny_http',
                upstreamStatus: bunnyResponse.status,
                detail,
              });
            }
            logger.error('[TUS Proxy] Bunny.net POST failed', {
              status: bunnyResponse.status,
              statusText: bunnyResponse.statusText,
              responseBody: errorBody,
              videoId,
            });
            return c.json({ error: 'Upload creation failed', details: errorBody }, bunnyResponse.status);
          }

          const location = bunnyUploadLocation(bunnyResponse.headers.get('Location'));
          if (!location) {
            logger.error('[TUS Proxy] Invalid Location header from Bunny', { videoId });
            return this.retryLater('Upload service gave no upload URL, retry');
          }
          if (!(await bunnyLostUpload(location, videoId, () => this.createBunnyHeaders(videoId, live.record)))) {
            bunnyUploadUrl = location;
            break;
          }
          logger.warn('[TUS Proxy] Bunny does not have the upload it just created', { videoId, attempt, attempts: BUNNY_CREATE_ATTEMPTS });
          if (attempt >= BUNNY_CREATE_ATTEMPTS) {
            return this.transientRetry(c, `post:${videoId}`, 'Upload service lost the upload, retry', 'bunny_lost_create', { videoId }, 404);
          }
        }
      }

      // A new key per created upload: a session is never overwritten, so no
      // location (or isolate cache) can read an old Bunny URL for it.
      const uploadKey = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      const session: TusUploadSession = {
        videoId,
        userId,
        bunnyUploadUrl,
        ...(toBunny ? {} : { target: 'r2' as const }),
        fileSize,
        uploadOffset: 0,
        createdAt,
        expiresAt: new Date(Date.now() + TUS_UPLOAD_SESSION_TTL_SECONDS * 1000).toISOString(),
        metadata,
        ...(adminImport ? { adminImport: true as const } : {}),
        ...(uploadRound ? { uploadRound } : {}),
      };

      // Two copies, each written once per upload: KV (fast path) and the video
      // record (survives KV trouble and an expired KV entry). One is enough.
      const [kvWrite, durableWrite] = await Promise.allSettled([
        kv.put(this.getSessionKey(uploadKey), JSON.stringify(session), {
          expirationTtl: TUS_UPLOAD_SESSION_TTL_SECONDS,
        }).then(() =>
          // The per-user index an account erasure finds the session through (lib/privacy/upload-traces.ts)
          userId
            ? kv.put(tusUploadIndexKey(userId, uploadKey), '1', { expirationTtl: TUS_UPLOAD_SESSION_TTL_SECONDS })
            : undefined,
        ),
        new R2Repository<z.infer<typeof BusinessVideo> & { tusUpload?: VideoTusUpload }>(this.env.videos)
          .updateObject(videoId, (video) => {
            if (video.uploadStatus === 'ready' || video.uploadStatus === 'processing' || (video as UploadRecord).abandoned || (video as UploadRecord).isDeleted) return false;
            if (((video as UploadRecord).uploadRound ?? 0) !== (uploadRound ?? 0)) return false;
            video.tusUpload = { sessionId: uploadKey, bunnyUploadUrl, ...(toBunny ? {} : { target: 'r2' as const }), fileSize, ...uploadedFile(metadata), createdAt, ...(adminImport ? { adminImport: true as const } : {}), ...(uploadRound ? { uploadRound } : {}) };
            // Bunny gets this upload instead of the one it lost
            const wait = waitsForBunny(video);
            if (wait) (video as UploadRecord).bunnyCopy = { ...wait, uploadKey, fileSize };
            return true;
          }),
      ]);
      if (kvWrite.status === 'rejected' && durableWrite.status === 'rejected') {
        logger.error('[TUS Proxy] Could not store the upload session anywhere', {
          videoId,
          kv: String(kvWrite.reason),
          r2: String(durableWrite.reason),
        });
        return this.retryLater('Session store unavailable, retry');
      }
      if (kvWrite.status === 'rejected') logger.warn('[TUS Proxy] KV session write failed; the video record holds it', { videoId, error: String(kvWrite.reason) });
      if (durableWrite.status === 'rejected') logger.warn('[TUS Proxy] Video record session write failed; KV holds it', { videoId, error: String(durableWrite.reason) });
      cacheSession(uploadKey, session);
      // Listed from here on, also when its first piece never comes
      await noteProgress(this.env, { videoId, uploadKey, target: toBunny ? 'bunny' : 'r2', fileSize, stored: 0, came: false, bytes: 0, ms: 0, stopped: null, ...uploaderApp(c.req.raw.headers) });
      resetTusTransientRetries(`post:${tusSessionId}`);
      resetTusTransientRetries(`post:${videoId}`);

      // Return proxy location: session id + video id (see buildTusUploadId)
      const proxyLocation = new URL(c.req.url);
      proxyLocation.pathname = `${proxyLocation.pathname.replace(/\/+$/, '')}/${buildTusUploadId(uploadKey, videoId)}`;
      proxyLocation.search = '';

      return new Response(null, {
        status: 201,
        headers: {
          'Location': proxyLocation.href,
          'Tus-Resumable': TUS_VERSION,
          'Access-Control-Expose-Headers': 'Location, Tus-Resumable',
        },
      });

    } catch (error) {
      rethrowBusy(error);
      logger.error('[TUS Proxy] POST error', error);
      return this.retryLater('Failed to create upload, retry');
    }
  }

  /**
   * HEAD - Get upload offset. Answers from Bunny; every failure that is not
   * "this upload is gone" is a 423 so the client retries the same upload.
   */
  async handleHead(c: any, uploadId: string): Promise<Response> {
    try {
      const lookup = await this.resolveSession(uploadId);
      if (lookup.kind === 'unavailable') return this.headRetryLater();
      if (lookup.kind === 'missing') return new Response(null, { status: 404, headers: { 'Tus-Resumable': TUS_VERSION, 'Cache-Control': 'no-store' } });
      let session = lookup.session;

      // Verify ownership
      if (session.userId !== this.authContext?.userId) {
        return new Response(null, { status: 403 });
      }
      const live = await this.liveUpload(session);
      if (live.kind === 'unavailable') return this.headRetryLater();
      if (live.kind === 'gone') return new Response(null, { status: 404, headers: { 'Tus-Resumable': TUS_VERSION, 'Cache-Control': 'no-store' } });
      if (live.kind === 'closed') return new Response(null, { status: 410, headers: { 'Tus-Resumable': TUS_VERSION, 'Cache-Control': 'no-store' } });
      session = this.whereItGoes(session, uploadId, live.record);
      if (session.target === 'r2') return await this.headR2(session, uploadId);
      const upstream = bunnyUploadLocation(session.bunnyUploadUrl ?? null);
      if (!upstream) {
        return new Response(null, { status: 404, headers: { 'Tus-Resumable': TUS_VERSION, 'Cache-Control': 'no-store' } });
      }

      // Forward HEAD to Bunny.net
      let bunnyResponse: Response;
      try {
        const bunnyHeaders = await this.createBunnyHeaders(session.videoId, live.record);
        bunnyResponse = await fetchBunnyUpload(upstream, {
          method: 'HEAD',
          headers: {
            ...bunnyHeaders,
            'Tus-Resumable': TUS_VERSION,
          },
        });
      } catch (error) {
        logger.warn('[TUS Proxy] Bunny.net HEAD failed', { uploadId, error: error instanceof Error ? error.message : String(error) });
        return this.headRetryLater();
      }

      if (!bunnyResponse.ok) {
        // Only Bunny saying the upload is gone means it is; our own copy has the bytes, so it goes on there
        if (isGoneStatus(bunnyResponse.status)) {
          if (await goOnInOwnStorage(this.env, session.videoId, parseTusUploadId(uploadId)?.sessionId ?? uploadId)) return await this.headR2(this.inOwnTarget(session, uploadId), uploadId);
          logger.warn('[TUS Proxy] Bunny no longer has the upload', { uploadId, status: bunnyResponse.status });
          return new Response(null, { status: bunnyResponse.status, headers: { 'Tus-Resumable': TUS_VERSION, 'Cache-Control': 'no-store' } });
        }
        logger.warn('[TUS Proxy] Bunny.net HEAD answered an error; client retries', { uploadId, status: bunnyResponse.status });
        return this.headRetryLater();
      }

      // Get current offset from Bunny
      const uploadOffset = bunnyResponse.headers.get('Upload-Offset');
      if (uploadOffset === null || !/^\d+$/.test(uploadOffset) || Number(uploadOffset) > session.fileSize) {
        logger.warn('[TUS Proxy] Bunny.net HEAD did not confirm the offset', { uploadId });
        return this.headRetryLater();
      }
      const uploadLength = bunnyResponse.headers.get('Upload-Length') || session.fileSize.toString();

      // The session is written once, by POST (SCALABILITY-AUDIT AV-24): the
      // offset always comes from Bunny, so nothing is written back here. A
      // complete upload whose final PATCH could not mark the video is marked
      // now (idempotent).
      if (session.fileSize > 0 && parseInt(uploadOffset, 10) >= session.fileSize) {
        await this.markUploaded(session, uploadId);
      } else {
        await this.noteReturn(session, uploadId, parseInt(uploadOffset, 10));
      }

      return new Response(null, {
        status: 200,
        headers: {
          'Upload-Offset': uploadOffset,
          'Upload-Length': uploadLength,
          'Tus-Resumable': TUS_VERSION,
          'Cache-Control': 'no-store',
          'Access-Control-Expose-Headers': 'Upload-Offset, Upload-Length, Tus-Resumable',
        },
      });

    } catch (error) {
      logger.error('[TUS Proxy] HEAD error', { uploadId, error: error instanceof Error ? error.message : String(error) });
      return this.headRetryLater();
    }
  }

  /**
   * PATCH - Upload chunk
   * This is the most critical method - must stream data efficiently
   */
  async handlePatch(c: any, uploadId: string): Promise<Response> {
    const began = Date.now();
    try {
      // Parse headers
      const uploadOffset = c.req.header('Upload-Offset');
      const contentType = c.req.header('Content-Type');

      // Validate content type
      if (contentType !== 'application/offset+octet-stream') {
        return c.json({ error: 'Invalid Content-Type' }, 415);
      }

      const lookup = await this.resolveSession(uploadId);
      if (lookup.kind === 'unavailable') {
        return this.transientRetry(c, uploadId, 'Session store unavailable, retry', 'session_store_unavailable', { uploadId });
      }
      if (lookup.kind === 'missing') {
        // The answer stays "Upload not found": a reason would tell a caller who has not been checked as the owner
        // whether a record exists. The cause goes to the log with the request's ray id, which the caller's response
        // also carries (cf-ray), so a PATCH that fails right after its create can be traced (#1957).
        logger.warn('[TUS Proxy] PATCH found no session for the upload', { uploadId, why: lookup.why, ray: requestIdOf(c.req.raw) });
        return c.json({ error: 'Upload not found' }, 404);
      }
      let session = lookup.session;

      // Verify ownership
      if (session.userId !== this.authContext?.userId) {
        return c.json({ error: 'Unauthorized' }, 403);
      }

      const live = await this.liveUpload(session);
      if (live.kind === 'unavailable') {
        return this.transientRetry(c, uploadId, 'Video store unavailable, retry', 'video_store_unavailable', { uploadId, videoId: session.videoId });
      }
      if (live.kind === 'gone') return c.json({ error: 'Upload not found' }, 404);
      if (live.kind === 'closed') return c.json({ error: 'Upload closed' }, 410);

      session = this.whereItGoes(session, uploadId, live.record);
      if (session.target === 'r2') return await this.patchR2(c, session, uploadId, live.record, began);

      const upstream = bunnyUploadLocation(session.bunnyUploadUrl ?? null);
      if (!upstream) {
        logger.error('[TUS Proxy] No bunnyUploadUrl in session', { uploadId });
        return c.json({ error: 'Upload not found' }, 404);
      }

      // IMPORTANT: Stream the request body directly to Bunny.net
      // Don't buffer the entire file in memory!
      const requestBody = c.req.raw.body;

      if (!requestBody) {
        return c.json({ error: 'No request body' }, 400);
      }

      // Never more bytes than the file announced at create (#1429: the plan's size limit checked that
      // length): refused before anything is forwarded, and a body without a length is cut at the end
      const lengthHeader = c.req.header('Content-Length');
      const offsetAt = uploadOffset === undefined ? 0 : Number(uploadOffset);
      if (!/^\d+$/.test(uploadOffset ?? '0') || !Number.isSafeInteger(offsetAt)) return apiError(c, 400, 'invalid_request', { error: 'Invalid Upload-Offset' });
      const declaredLength = lengthHeader !== undefined && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null;
      const room = session.fileSize - offsetAt;
      if (!(session.fileSize > 0) || room < 0 || (declaredLength !== null && declaredLength > room)) {
        logger.warn('[TUS Proxy] PATCH past the announced length refused', { uploadId, fileSize: session.fileSize, offset: offsetAt, length: declaredLength });
        return apiError(c, 413, 'payload_too_large', { error: 'This chunk goes past the length announced when the upload was created' });
      }
      // An upload marked failed before all of it arrived goes on with this piece
      if (live.record.uploadStatus === 'failed') await reopenStoppedUpload(this.env, session.videoId, parseTusUploadId(uploadId)?.sessionId ?? uploadId);
      // Each part of the chunk is a PATCH of its own at Bunny and an object in our own copy (docs/media-delivery/ORIGINALS.md)
      let arrival: Awaited<ReturnType<typeof storeArriving>>;
      try {
        arrival = await storeArriving({
          body: requestBody,
          offset: offsetAt,
          length: declaredLength,
          room,
          store: bunnyPartStore({
            fileSize: session.fileSize,
            copy: { env: this.env, videoId: session.videoId, uploadKey: parseTusUploadId(uploadId)?.sessionId ?? uploadId, memory: this.parts },
            request: async (method, headers, body) => fetchBunnyUpload(upstream, {
              method,
              headers: { ...(await this.createBunnyHeaders(session.videoId, live.record)), 'Tus-Resumable': TUS_VERSION, ...headers },
              ...(body ? { body } : {}),
            }),
          }),
        });
      } catch (error) {
        return this.transientRetry(c, uploadId, 'Upload service unreachable, retry', 'bunny_network', {
          uploadId,
          videoId: session.videoId,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      await this.note(c, session, uploadId, offsetAt, began, arrival);
      if (arrival.end === 'overflow') {
        logger.warn('[TUS Proxy] PATCH body ran past the announced length', { uploadId, fileSize: session.fileSize, offset: offsetAt });
        return apiError(c, 413, 'payload_too_large', { error: 'This chunk goes past the length announced when the upload was created' });
      }
      if (arrival.end === 'store_failed' && arrival.error instanceof BunnyOffsetUnconfirmed) {
        logger.warn('[TUS Proxy] Bunny.net PATCH did not confirm the offset', { uploadId });
        return this.retryLater('Upload service did not confirm the offset, retry');
      }
      if (arrival.end === 'store_failed' && !(arrival.error instanceof BunnyPartRefused)) {
        return this.transientRetry(c, uploadId, 'Upload service unreachable, retry', 'bunny_network', {
          uploadId,
          videoId: session.videoId,
          error: arrival.error instanceof Error ? arrival.error.message : String(arrival.error),
        });
      }
      if (arrival.end === 'store_failed') {
        const refused = arrival.error as BunnyPartRefused;
        // Bunny lost it, our copy did not: the client asks HEAD, which answers where our copy ends
        if (isGoneStatus(refused.status) && (await goOnInOwnStorage(this.env, session.videoId, parseTusUploadId(uploadId)?.sessionId ?? uploadId))) {
          markExpectedRetry(c);
          return this.retryLater('Upload interrupted, ask for the offset and go on', true);
        }
        // 409 (offset mismatch) is retried by the client after a HEAD; 404/410
        // mean the upload is gone. Everything transient becomes a 503.
        if (refused.status === 409 || refused.status === 404 || refused.status === 410) {
          logger.warn('[TUS Proxy] Bunny.net PATCH rejected', { uploadId, status: refused.status, statusText: refused.statusText });
          return new Response(JSON.stringify({ error: 'Upload failed' }), {
            status: refused.status,
            headers: { 'Content-Type': 'application/json', 'Tus-Resumable': TUS_VERSION },
          });
        }
        if (isTransientUpstreamStatus(refused.status)) {
          return this.transientRetry(c, uploadId, 'Upload service busy, retry', 'bunny_http', {
            uploadId,
            videoId: session.videoId,
            status: refused.status,
            statusText: refused.statusText,
          }, refused.status);
        }
        if (isUpstreamAuthFailure(refused.status)) {
          const detail = `bunny_http (auth_failure: ${refused.status})`;
          noteUpstream('bunny_http', refused.status);
          breadcrumb('tus-retry', detail);
          logger.error('[TUS Proxy] Bunny.net PATCH rejected credentials', {
            uploadId,
            videoId: session.videoId,
            status: refused.status,
            statusText: refused.statusText,
          });
          return this.retryLater('Upload service unavailable, retry', false, {
            cause: 'bunny_http',
            upstreamStatus: refused.status,
            detail,
          });
        }
        logger.error('[TUS Proxy] Bunny.net PATCH failed', { uploadId, status: refused.status, statusText: refused.statusText });
        return c.json({ error: 'Upload failed' }, refused.status);
      }
      if (arrival.end !== 'complete') return this.brokenOff(c, uploadId, offsetAt, arrival.offset);
      const offsetNow = arrival.offset;

      // No session write per chunk (SCALABILITY-AUDIT AV-24): the stored offset
      // was never read, and a KV write per chunk ran into KV's one write per
      // second per key (a 500 mid-upload) and left other locations reading a
      // stale copy. The session stays as POST wrote it.
      // Upload complete: mark it (never fails the chunk Bunny already took)
      if (offsetNow >= session.fileSize && !(await this.markUploaded(session, uploadId))) return c.json({ error: 'Upload not found' }, 404);
      resetTusTransientRetries(uploadId);

      return new Response(null, {
        status: 204,
        headers: {
          'Upload-Offset': String(offsetNow),
          'Tus-Resumable': TUS_VERSION,
          'Access-Control-Expose-Headers': 'Upload-Offset, Tus-Resumable',
        },
      });

    } catch (error) {
      logger.error('[TUS Proxy] PATCH error', {
        uploadId,
        errorMessage: error instanceof Error ? error.message : String(error),
        errorName: error instanceof Error ? error.name : undefined,
      });
      return this.retryLater('Upload failed, retry');
    }
  }

  /**
   * DELETE - Terminate upload
   */
  async handleDelete(c: any, uploadId: string): Promise<Response> {
    try {
      logger.debug('[TUS Proxy] DELETE - Terminate upload', { uploadId });

      const lookup = await this.resolveSession(uploadId);
      if (lookup.kind === 'unavailable') {
        return this.transientRetry(c, uploadId, 'Session store unavailable, retry', 'session_store_unavailable', { uploadId });
      }
      if (lookup.kind === 'missing') return new Response(null, { status: 404 });
      let session = lookup.session;

      // Verify ownership
      if (session.userId !== this.authContext?.userId) {
        return new Response(null, { status: 403 });
      }

      const live = await this.liveUpload(session);
      if (live.kind === 'unavailable') {
        return this.transientRetry(c, uploadId, 'Video store unavailable, retry', 'video_store_unavailable', { uploadId, videoId: session.videoId });
      }
      if (live.kind === 'gone') return new Response(null, { status: 404 });
      if (live.kind === 'closed') return new Response(null, { status: 410 });

      session = this.whereItGoes(session, uploadId, live.record);
      if (session.target === 'r2') {
        // Never the bytes of a finished upload: they are the video's only copy
        if (this.ownTargetFinished(live.record)) return c.json({ error: 'Upload already completed' }, 409);
        forgetParts(this.parts);
        await deleteR2Upload(this.env, session.videoId, parseTusUploadId(uploadId)?.sessionId ?? uploadId);
      } else {
        // Forward DELETE to Bunny.net
        const upstream = bunnyUploadLocation(session.bunnyUploadUrl ?? null);
        if (!upstream) return new Response(null, { status: 404 });
        const bunnyHeaders = await this.createBunnyHeaders(session.videoId, live.record);
        await fetchBunnyUpload(upstream, {
          method: 'DELETE',
          headers: {
            ...bunnyHeaders,
            'Tus-Resumable': TUS_VERSION,
          },
        });
      }

      await forgetProgress(this.env, session.videoId);
      // Delete session from KV
      const parsed = parseTusUploadId(uploadId);
      if (parsed) {
        sessionCache.delete(parsed.sessionId);
        await this.getSessionStore().delete(this.getSessionKey(parsed.sessionId));
      }

      // Track upload cancellation
      const queue = new Queue(this.env.queue);
      await queue.send(MessageType.VideoUploadCancelled, {
        videoId: session.videoId,
        userId: session.userId,
        uploadId,
        timestamp: new Date().toISOString(),
      });

      resetTusTransientRetries(uploadId);

      return new Response(null, {
        status: 204,
        headers: {
          'Tus-Resumable': TUS_VERSION,
        },
      });

    } catch (error) {
      rethrowBusy(error);
      logger.error('[TUS Proxy] DELETE error', { uploadId, error });
      return this.retryLater('Failed to terminate upload, retry');
    }
  }

  /**
   * Parse TUS Upload-Metadata header
   * Format: key1 base64value1,key2 base64value2
   */
  private parseUploadMetadata(metadataHeader: string): Record<string, string> | null {
    return parseTusMetadata(metadataHeader);
  }
}

const TUS_GATE_USER = 'X-Tus-Gate-User';

/** How long a HEAD or DELETE waits for a PATCH that is being stored. */
export const GATE_WAIT_MS = 10_000;

/**
 * One object per upload key across Worker isolates. Hold the gate through the storage write
 * and finalization. HEAD must not answer with the previous offset while a PATCH is committing.
 *
 * A client asks HEAD only after its last chunk ended for it. When that chunk is still being stored here, the line
 * broke after its last byte and before the answer: the HEAD waits for it and answers the offset behind it.
 */
export class TusUploadGate {
  private running: Promise<void> | null = null;
  private readonly parts = newPartMemory();
  private readonly pace = newPace();
  private readonly router = new Hono();
  /** Its tenant's */
  readonly env: ConstructorParameters<typeof TusProxy>[0];

  constructor(private readonly state: DurableObjectState, env: ConstructorParameters<typeof TusProxy>[0], waitMs = GATE_WAIT_MS) {
    configureLogging(env);
    // The last piece finishes the upload, which writes the video's record: its index rows follow, as in the Worker
    env = this.env = withSearchSync(withDiscoveryVisibilityWrites(tenantObjectEnv(state, env)), state);
    this.router.all('*', async (c) => {
      const userId = c.req.header(TUS_GATE_USER);
      if (!userId) return apiError(c, 403, 'forbidden');
      if (this.running && c.req.method !== 'PATCH') {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([this.running, new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
        clearTimeout(timer);
      }
      if (this.running) return apiError(c, 423, 'busy', undefined, {
        'Retry-After': String(RETRY_AFTER_SECONDS),
        'Tus-Resumable': TUS_VERSION,
        'Cache-Control': 'no-store',
      });

      let finished!: () => void;
      this.running = new Promise((resolve) => { finished = resolve; });
      try {
        const uploadId = decodeURIComponent(c.req.path.split('/').pop()!);
        const proxy = new TusProxy(env, { userId }, true, this.parts, this.pace);
        switch (c.req.method) {
          case 'HEAD': return await proxy.handleHead(c, uploadId);
          case 'PATCH': return await proxy.handlePatch(c, uploadId);
          case 'DELETE': return await proxy.handleDelete(c, uploadId);
          default: return apiError(c, 405, 'method_not_allowed');
        }
      } finally {
        this.pace.clock = Date.now();
        this.running = null;
        finished();
      }
    });
  }

  fetch(request: Request): Promise<Response> {
    const response = Promise.resolve(this.router.fetch(request));
    // If the client drops the connection after the body arrived, finish the storage operation.
    this.state.waitUntil(response);
    return response;
  }
}

objectRunsForTenant(TusUploadGate);

/** Wait before asking the gate again after a lost connection (HEAD only: it has no body to resend). */
export const GATE_HEAD_RETRY_DELAYS_MS = [200] as const;

function gatedUpload(c: Context, uploadId: string, userId: string | undefined): Promise<Response> | undefined {
  const gate = c.env.TUS_UPLOAD_GATE as DurableObjectNamespace | undefined;
  const uploadKey = parseTusUploadId(uploadId)?.sessionId;
  if (!gate || !uploadKey || !userId) return undefined;
  // This binding is internal. Forward the authenticated identity, overwriting any client header.
  const headers = new Headers(c.req.raw.headers);
  headers.delete('Authorization');
  headers.set(TUS_GATE_USER, userId);
  return callGate(c, gate, uploadKey, uploadId, headers);
}

/**
 * Copies error-trail metadata passed back from TusUploadGate onto the Worker's
 * AsyncLocalStorage trail and strips the internal headers before the client sees the response.
 */
function absorbGateTrailHeaders(res: Response): Response {
  const cause = res.headers.get(TUS_INTERNAL_CAUSE_HEADER);
  const statusHeader = res.headers.get(TUS_INTERNAL_UPSTREAM_STATUS_HEADER);
  const detail = res.headers.get(TUS_INTERNAL_DETAIL_HEADER);
  if (!cause && !statusHeader && !detail) return res;

  if (cause) {
    const parsedStatus = statusHeader && /^\d+$/.test(statusHeader) ? Number(statusHeader) : undefined;
    noteUpstream(cause, parsedStatus);
    breadcrumb('tus-retry', detail || cause);
  }
  const cleanHeaders = new Headers(res.headers);
  cleanHeaders.delete(TUS_INTERNAL_CAUSE_HEADER);
  cleanHeaders.delete(TUS_INTERNAL_UPSTREAM_STATUS_HEADER);
  cleanHeaders.delete(TUS_INTERNAL_DETAIL_HEADER);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: cleanHeaders,
  });
}

/**
 * The call into the upload's gate object. When the connection to it is lost ("Network connection
 * lost.", the object reset by a deploy) the call threw out of the route as an unhandled 500 (#2201).
 * A HEAD is asked again once; a PATCH's body is already spent, so it answers 503 + Retry-After and
 * tus-js-client sends the chunk again after a HEAD, like every other transient path (#868).
 */
async function callGate(c: Context, gate: DurableObjectNamespace, uploadKey: string, uploadId: string, headers: Headers): Promise<Response> {
  const method = c.req.method;
  const retries = method === 'HEAD' ? GATE_HEAD_RETRY_DELAYS_MS : [];
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await gate.get(gate.idFromName(uploadKey)).fetch(new Request(c.req.raw, { headers }));
      return absorbGateTrailHeaders(response);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const transient = isTransientStorageError(error) || (error as { retryable?: unknown } | null)?.retryable === true;
      if (transient && attempt < retries.length) {
        await new Promise((resolve) => setTimeout(resolve, retries[attempt]));
        continue;
      }
      // Not a lost connection: a real fault the Errors page must show (the client still retries)
      const proxy = new TusProxy(c.env, undefined);
      if (!transient) {
        logger.error('[TUS Proxy] Upload gate call failed', { uploadId, method, error: message });
        return method === 'HEAD' ? proxy.headRetryLater() : proxy.retryLater('Upload service unreachable, retry', false);
      }
      if (method === 'HEAD') {
        logger.warn('[TUS Proxy] Upload gate unreachable; client retries', { uploadId, method, attempts: attempt + 1, error: message });
        return proxy.headRetryLater();
      }
      const decision = recordTusTransientRetry(uploadId);
      if (!decision.escalate) {
        markExpectedRetry(c);
        logger.warn('[TUS Proxy] Upload gate unreachable; client retries', { uploadId, method, attempts: attempt + 1, retryCount: decision.count, error: message });
        return proxy.retryLater('Upload service unreachable, retry', true);
      }
      noteUpstream('tus_gate_unreachable');
      breadcrumb('tus-retry', `tus_gate_unreachable (${decision.reason}: ${decision.count}/${decision.globalCount})`);
      logger.error('[TUS Proxy] Upload gate repeatedly unreachable; escalating', {
        uploadId,
        method,
        attempts: attempt + 1,
        escalationReason: decision.reason,
        retryCount: decision.count,
        globalRetryCount: decision.globalCount,
        error: message,
      });
      return proxy.retryLater('Upload service unreachable, retry', false);
    }
  }
}

/** Create the Hono router for TUS endpoints. */
export function createTusRouter(): Hono {
  const router = new Hono();

  // OPTIONS - Handle preflight and capabilities
  router.options('/', async (c) => {
    const authContext = getAuthContext(c);
    const proxy = new TusProxy(c.env, authContext);
    return proxy.handleOptions(c);
  });

  router.options('/:uploadId', async (c) => {
    const authContext = getAuthContext(c);
    const proxy = new TusProxy(c.env, authContext);
    return proxy.handleOptions(c);
  });

  // POST - Create upload
  router.post('/', async (c) => {
    const authContext = getAuthContext(c);
    const proxy = new TusProxy(c.env, authContext);
    return proxy.handlePost(c);
  });

  // HEAD - Get upload offset.
  // Hono dispatches HEAD requests to GET routes (and drops the body), so a
  // route registered with router.on('HEAD') is never matched; without this
  // every resume check returned 404 and tus restarted uploads from byte 0.
  router.get('/:uploadId', async (c) => {
    if (c.req.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { Allow: 'POST, HEAD, PATCH, DELETE, OPTIONS' } });
    }
    const authContext = getAuthContext(c);
    const uploadId = c.req.param('uploadId');
    const proxy = new TusProxy(c.env, authContext);
    return gatedUpload(c, uploadId, authContext?.userId) ?? proxy.handleHead(c, uploadId);
  });

  // PATCH - Upload chunk
  router.patch('/:uploadId', async (c) => {
    const authContext = getAuthContext(c);
    const uploadId = c.req.param('uploadId');
    const proxy = new TusProxy(c.env, authContext);
    return gatedUpload(c, uploadId, authContext?.userId) ?? proxy.handlePatch(c, uploadId);
  });

  // DELETE - Terminate upload
  router.delete('/:uploadId', async (c) => {
    const authContext = getAuthContext(c);
    const uploadId = c.req.param('uploadId');
    const proxy = new TusProxy(c.env, authContext);
    return gatedUpload(c, uploadId, authContext?.userId) ?? proxy.handleDelete(c, uploadId);
  });

  return router;
}
