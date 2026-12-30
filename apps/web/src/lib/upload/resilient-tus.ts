/**
 * Resilient TUS uploads: a file always goes on from the byte the server has, and never ends because
 * of the internet.
 *
 * - One loop of our own around tus-js-client: any lost connection, silence, 5xx, 408 or 429 waits and
 *   tries again for as long as the page is open (network-wake.ts), and at once when the internet is
 *   back. Every try asks the server for the true offset (HEAD) before a byte is sent.
 * - A connection that says nothing (no error, no progress) is ended after a while and tried again.
 * - The pieces fit the line (line.ts): at most 10 s of sending, and on a line that breaks at most a twelfth
 *   of the time it stays up (line-memory.ts). The server gets nothing of a piece whose connection broke.
 * - Transient HEAD answers reach tus-js-client as 423: for any other HEAD error it would begin a NEW
 *   upload. A HEAD 404/410 is asked again a few times before it counts (Bunny's HEAD can answer 404
 *   for a moment for an upload it holds); then the SAME video is re-authorised through uploadResume,
 *   and only when the server really lost the bytes does its file start again.
 * - Every request carries a fresh access token. When there is none because the person is signed out,
 *   the upload waits and goes on by itself after the sign-in.
 * - Only these stop it: pause, cancel, the video was deleted, the account may not upload, the file
 *   can no longer be read, or an answer that trying again cannot change.
 */
import * as tus from 'tus-js-client';
import { logger } from '@/lib/logger-client';
import { videoMimeTypeOf } from './video-formats';
import { readBytes } from './fingerprint';
import { grantedUploadUrl, type EarlierUpload } from './same-upload';
import { TOO_LONG } from './tier-limits';
import { GOOD_BYTES_PER_SECOND, SpeedMeter, firstPieceBytes, lastAnswerLimitMs, limitsForFile, nextPieceBytes, pieceBytesAfterBreak, pieceLimits, questionSilenceLimitMs, silenceLimitMs, type PieceLimits, type UploadLine } from './line';
import { lineMemory, type LineMemory } from './line-memory';
import { TOLD_FROM_TRY, browserOffline, onNetworkWake, retryWaitMs, waitForRetry } from './network-wake';
import { TimeLeft } from './time-left';
import type { UploadTimeLeft } from '@al-ummah/shared-types';

/** Chunk size: see apps/web/src/lib/upload/README.md "Chunk size" for the QA measurements. */
export const DEFAULT_TUS_CHUNK_SIZE = 50 * 1024 * 1024;

/**
 * Chunk size set in localStorage (`aun:tus-chunk-size`, bytes): lets the
 * release E2E upload a small file in several chunks. Bounded to 1-90 MB
 * (Workers accept up to 100 MB per request).
 */
export const CHUNK_SIZE_OVERRIDE_KEY = 'aun:tus-chunk-size';
export function chunkSizeOverride(): number | undefined {
  try {
    const raw = typeof window !== 'undefined' ? window.localStorage.getItem(CHUNK_SIZE_OVERRIDE_KEY) : null;
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n >= 1024 * 1024 && n <= 90 * 1024 * 1024 ? Math.floor(n) : undefined;
  } catch {
    return undefined;
  }
}

/** 404/410 re-authorisations without a byte accepted in between (via uploadResume). */
export const MAX_REAUTHORISATIONS = 3;

export type TusFailureAction = 'retry' | 'refresh-auth' | 'reauthorise' | 'fatal';

/**
 * What to do about a failed TUS request, from its HTTP status (undefined/0 =
 * network error, CORS-less gateway error or aborted connection).
 */
export function classifyTusFailure(status: number | undefined | null): TusFailureAction {
  if (!status) return 'retry';
  if (status === 401) return 'refresh-auth';
  if (status === 404 || status === 410) return 'reauthorise';
  if (status >= 500 || status === 408 || status === 409 || status === 423 || status === 425 || status === 429) return 'retry';
  return 'fatal';
}

/**
 * HEAD answers that must not make tus-js-client create a new upload: it does
 * that for every non-2xx HEAD except 423, so these become 423 (retried).
 */
export function shouldMaskHeadStatus(method: string, status: number): boolean {
  if (method.toUpperCase() !== 'HEAD') return false;
  return status === 0 || status >= 500 || status === 408 || status === 429 || status === 401;
}

/**
 * HEAD 404/410 answers per upload URL masked as 423 before one is believed: about 15 s with the
 * waits of network-wake.ts (0, 1, 4, 10 s). A 2xx HEAD resets the count.
 */
export const HEAD_GONE_CONFIRMATIONS = 4;

export function isGoneStatus(status: number): boolean {
  return status === 404 || status === 410;
}

export function failureStatus(error: unknown): number | undefined {
  const res = (error as tus.DetailedError | undefined)?.originalResponse;
  return res ? res.getStatus() : undefined;
}

/** Fingerprint per video and file (its content too, when it could be read), so a reload resumes this file's own upload URL. */
export function uploadFingerprint(file: Pick<File, 'name' | 'size' | 'lastModified'>, videoId: string, hash?: string): string {
  return `aun-tus:${videoId}:${file.name}:${file.size}:${file.lastModified}${hash ? `:${hash}` : ''}`;
}

/**
 * Wraps the default stack: masks transient HEAD failures as 423, reports 401s, and asks a HEAD
 * 404/410 again HEAD_GONE_CONFIRMATIONS times before tus-js-client is told.
 */
export class ResilientHttpStack implements tus.HttpStack {
  /** HEAD 404/410 answers masked so far, per upload URL */
  private readonly goneHeads = new Map<string, number>();

  constructor(
    private readonly inner: tus.HttpStack = new tus.DefaultHttpStack({}),
    private readonly onUnauthorized?: () => void,
    /** A HEAD kept answering 404/410 */
    private readonly onUploadLost?: (url: string, status: number) => void,
  ) {}

  getName(): string {
    return 'ResilientHttpStack';
  }

  createRequest(method: string, url: string): tus.HttpRequest {
    const req = this.inner.createRequest(method, url);
    const onUnauthorized = this.onUnauthorized;
    const goneHeads = this.goneHeads;
    const onUploadLost = this.onUploadLost;
    return {
      getMethod: () => req.getMethod(),
      getURL: () => req.getURL(),
      setHeader: (h, v) => req.setHeader(h, v),
      getHeader: (h) => req.getHeader(h),
      setProgressHandler: (fn) => req.setProgressHandler(fn),
      abort: () => req.abort(),
      getUnderlyingObject: () => req.getUnderlyingObject(),
      send: async (body) => {
        const res = await req.send(body);
        const status = res.getStatus();
        if (status === 401) onUnauthorized?.();
        const head = req.getMethod().toUpperCase() === 'HEAD';
        let mask = shouldMaskHeadStatus(req.getMethod(), status);
        if (head && status >= 200 && status < 300) goneHeads.delete(url);
        if (head && isGoneStatus(status)) {
          const seen = goneHeads.get(url) ?? 0;
          if (seen < HEAD_GONE_CONFIRMATIONS) {
            goneHeads.set(url, seen + 1);
            mask = true;
          } else {
            goneHeads.delete(url);
            onUploadLost?.(url, status);
          }
        }
        if (!mask) return res;
        return {
          getStatus: () => 423,
          getHeader: (h: string) => res.getHeader(h),
          getBody: () => res.getBody(),
          getUnderlyingObject: () => res.getUnderlyingObject(),
        };
      },
    };
  }
}

/** What uploadResume said about a video. */
export type ReauthoriseResult =
  | ({ kind: 'grant'; tusSessionId: string; title?: string; finishBy?: string; chunkSize?: number; minChunkSize?: number } & EarlierUpload)
  | { kind: 'completed' }
  /** `tooLong`: the server measured it after the upload and refused its length */
  | { kind: 'gone'; message: string; tooLong?: boolean };

/** A connection that died without a word must not hold the upload for ever. */
const ANSWER_WITHIN_MS = 30_000;

/**
 * Ask the API to re-authorise an unfinished upload of the same video.
 * Throws on transient failures (network, 5xx) so the caller retries.
 */
export async function requestUploadResume(
  apiUrl: string,
  videoId: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
): Promise<ReauthoriseResult> {
  const res = await fetchImpl(`${apiUrl.replace(/\/+$/, '')}/api/videos/upload/resume/${encodeURIComponent(videoId)}`, {
    method: 'GET',
    headers,
    cache: 'no-store',
    signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
  });
  const body = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    completed?: boolean;
    error?: string;
    problem?: string;
    result?: { chunkSize?: number; minChunkSize?: number; tusSessionId?: string; finishBy?: string; videoMetadata?: { title?: string } } & EarlierUpload;
  };
  if (res.ok && body.result?.tusSessionId) {
    return {
      kind: 'grant',
      tusSessionId: body.result.tusSessionId,
      tusUploadId: body.result.tusUploadId,
      tusUploadFileSize: body.result.tusUploadFileSize,
      tusUploadFileName: body.result.tusUploadFileName,
      tusUploadFileHash: body.result.tusUploadFileHash,
      title: body.result.videoMetadata?.title,
      chunkSize: body.result.chunkSize,
      minChunkSize: body.result.minChunkSize,
      ...(body.result.finishBy ? { finishBy: body.result.finishBy } : {}),
    };
  }
  if (res.status === 409 && body.completed) return { kind: 'completed' };
  if (res.status === 401 || res.status === 408 || res.status === 429 || res.status >= 500) {
    throw new Error(`upload resume ${res.status}`);
  }
  return { kind: 'gone', message: body.error || `Upload cannot be resumed (${res.status})`, ...(body.problem === TOO_LONG ? { tooLong: true } : {}) };
}

/**
 * Tell the API an upload cannot finish (POST /api/videos/upload/failed/:id):
 * the video is flagged for a re-upload, the uploader notified and admins see
 * it. Best effort with a few retries; never throws.
 */
export async function reportUploadFailure(
  apiUrl: string,
  videoId: string,
  headers: Record<string, string>,
  reason: string,
  opts: { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {},
): Promise<boolean> {
  const doFetch = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  for (const delay of [0, 2000, 10000, 30000]) {
    if (delay) await sleep(delay);
    try {
      const res = await doFetch(`${apiUrl.replace(/\/+$/, '')}/api/videos/upload/failed/${encodeURIComponent(videoId)}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: reason.slice(0, 500) }),
      });
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 408 && res.status !== 429)) return res.ok;
    } catch {
      // network: next attempt
    }
  }
  return false;
}

export function tusEndpointFor(apiUrl: string): string {
  return `${apiUrl.replace(/\/+$/, '')}/api/videos/tus`;
}

export function apiUrlFromTusEndpoint(endpoint: string): string {
  return endpoint.replace(/\/api\/videos\/tus\/?$/, '');
}

/** What a custom `fileReader` uploads (a Takeout zip entry): the name, size and date the upload is fingerprinted with. */
export interface UploadInput {
  name: string;
  size: number;
  type: string;
  lastModified: number;
}

export interface ResilientUploadOptions {
  /** A File, or with `fileReader` any input that reader opens (a Takeout zip entry). */
  file: File | UploadInput;
  /** The API TUS proxy endpoint (…/api/videos/tus). */
  endpoint: string;
  videoId: string;
  tusSessionId: string;
  /** SHA-256 of the file's first and last MiB (fingerprint.ts): the server keeps it, so only the same file goes on in this upload. */
  fileHash?: string;
  /** An existing proxy upload of this file to resume (full URL; same-upload.ts). */
  uploadUrl?: string;
  /** The largest piece of this browser, and the smallest one the server takes. */
  chunkSize?: number;
  minChunkSize?: number;
  metadata?: Record<string, string>;
  /** "Bearer <token>" for each request; force=true after a 401. null: signed out; throws when it cannot tell. */
  getAuthorization: (force: boolean) => Promise<string | null>;
  /** uploadResume for this video. */
  reauthorise: (videoId: string) => Promise<ReauthoriseResult>;
  /** The upload cannot finish: flag it for a re-upload (reportUploadFailure). */
  reportFailure?: (videoId: string, reason: string) => Promise<unknown>;
  /** The share to show: what the server has (an estimate inside a large piece), never backwards. */
  onProgress?: (bytesUploaded: number, bytesTotal: number) => void;
  /** Bytes the server confirmed: what is safe when the page closes now. */
  onSaved?: (bytes: number) => void;
  /** Where the upload lives on the server (kept, so the page finds it again after it was closed). */
  onUploadUrl?: (url: string) => void;
  /** It goes on from bytes the server already had: after a start, or after waiting. */
  onGoingOn?: (bytes: number) => void;
  onState?: (state: UploadSendState) => void;
  /** True while it is not sending for a while (waiting for internet, or for the sign-in). */
  onReconnecting?: (reconnecting: boolean) => void;
  onTimeLeft?: (step: UploadTimeLeft | null) => void;
  onSuccess?: () => void;
  /** It stopped for good; an UploadStopped says why when the person can be told a real reason. */
  onError?: (error: Error) => void;
  /** The page's shared line: every byte handed to it is measured there too. */
  line?: UploadLine;
  /** What the line did before (the page's shared memory when not given). */
  memory?: LineMemory;
  /** Reads the bytes instead of tus's own File reader (lib/youtube-import/zip-entry-reader.ts streams a zip entry). */
  fileReader?: tus.FileReader;
  /** Test seams. */
  httpStack?: tus.HttpStack;
  urlStorage?: tus.UrlStorage;
  sleep?: (ms: number, stop: AbortSignal) => Promise<void>;
  /** How long a silent connection is waited for (silenceLimitMs when not given). */
  silenceMs?: number;
}

/**
 * sending: bytes are on their way (a short break still counts); waiting: no internet, or the server
 * does not answer; signin: the person is signed out and nothing can go on without them.
 */
export type UploadSendState = 'sending' | 'waiting' | 'signin';

/** Why an upload stopped for a reason a person can be told. */
export type UploadStoppedReason = 'deleted' | 'long' | 'account' | 'file';

export class UploadStopped extends Error {
  constructor(readonly reason: UploadStoppedReason, message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'UploadStopped';
  }
}

/** No token because the person is signed out (a token that could not be fetched throws something else). */
class SignedOutError extends Error {}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Errors of a file that is gone, moved or changed since it was picked. */
const UNREADABLE = new Set(['NotReadableError', 'NotFoundError', 'EntryReadError']);
/** So much of what was handed over may still wait in this computer: only what is beyond it moves the bar. */
const ARRIVES_WITHIN_BYTES = 8 * 1024 * 1024;
/** The first seconds of a piece only fill the computer's own buffers; the speed is judged after them. */
const PIECE_WARM_UP_MS = 3_000;
const PIECE_JUDGED_AFTER_MS = 10_000;
/** A piece that would still need longer than this is cut and goes on in smaller ones. */
const PIECE_TOO_LONG_MS = 100_000;
/** Bytes flowing for this long after a break: it is over. */
const FLOWING_AFTER_MS = 2_000;
const SIGN_IN_CHECK_MS = 15_000;
const UNAUTHORISED_BEFORE_SIGN_IN = 3;
/** A connection that was up before the internet came back is given this long to show a sign of life. */
const SIGN_OF_LIFE_MS = 5_000;
const SILENCE_CHECK_MS = 2_000;

interface Piece {
  start: number;
  size: number;
  at: number;
  handed: number;
  handedAfterWarmUp: number | null;
}

/** One file's upload into one video (see the top of this file). */
export class ResilientUpload {
  private upload: tus.Upload | null = null;
  private sessionId: string;
  private uploadUrl: string | undefined;
  /** Each try has a number: whatever an earlier try still reports is not listened to */
  private run = 0;
  private stopper = new AbortController();
  private aborted = true;
  private finished = false;
  private authStale = false;
  private unauthorised = 0;
  private state: UploadSendState = 'sending';

  private tries = 0;
  private silences = 0;
  private reauthorisations = 0;
  private needsReauthorisation = false;
  /** The last request got its token and was sent */
  private requestLeft = false;
  /** The upload URL that answered 404 for good: a grant that names it again cannot be resumed */
  private lostUrl: string | undefined;
  /** The upload URL that answered 410: it goes on only when the server names it again */
  private closedUrl: string | undefined;

  /** What the server has, as far as we know */
  private saved = 0;
  private shown = 0;
  private sayGoingOn = true;
  private lastSign = 0;
  private piece: Piece | null = null;
  private pieceBytes: number;
  private limits: PieceLimits;
  private readonly memory: LineMemory;
  private readonly speed = new SpeedMeter();
  private readonly timeLeft = new TimeLeft();
  private timeLeftShown: UploadTimeLeft | null = null;

  private silenceTimer: ReturnType<typeof setInterval> | null = null;
  private stopListening: (() => void) | null = null;
  private readonly sleep: (ms: number, stop: AbortSignal) => Promise<void>;
  private readonly httpStack: ResilientHttpStack;

  constructor(private readonly opts: ResilientUploadOptions) {
    this.sessionId = opts.tusSessionId;
    this.uploadUrl = opts.uploadUrl;
    this.sleep = opts.sleep ?? waitForRetry;
    this.memory = opts.memory ?? lineMemory();
    const fixed = chunkSizeOverride();
    this.limits = fixed ? { min: fixed, max: fixed } : pieceLimits(opts.chunkSize ?? DEFAULT_TUS_CHUNK_SIZE, { minChunkSize: opts.minChunkSize });
    this.pieceBytes = firstPieceBytes(this.memory.speed(), this.memory.pieceSeconds(), this.limitsAt(this.memory.speed()));
    this.httpStack = new ResilientHttpStack(opts.httpStack, () => {
      this.authStale = true;
      this.unauthorised++;
    });
  }

  get videoId(): string {
    return this.opts.videoId;
  }

  private limitsAt(speed: number | null): PieceLimits {
    return limitsForFile(this.limits, this.opts.file.size, speed);
  }

  isReconnecting(): boolean {
    return this.state !== 'sending';
  }

  /** Start or go on (also Pause→Resume and Try again), from what the server has. */
  async start(): Promise<void> {
    if (this.finished) return;
    this.aborted = false;
    this.reauthorisations = 0;
    this.tries = 0;
    this.unauthorised = 0;
    this.sayGoingOn = true;
    this.speed.reset();
    this.timeLeft.begins(this.memory.speed() !== null);
    this.listen();
    if (browserOffline()) this.setState('waiting');
    await this.begin();
  }

  /** Pause (the upload stays on the server) or cancel (`remove`: it is ended there too). */
  async abort(remove = false): Promise<void> {
    this.aborted = true;
    this.run++;
    this.quiet();
    this.setState('sending');
    const upload = this.upload ?? (remove && this.uploadUrl ? this.build(this.run) : null);
    if (!upload) return;
    if (remove && !upload.url) upload.url = this.uploadUrl ?? null;
    await upload.abort(remove).catch(() => undefined);
  }

  /** One try: the granted session if one is needed, the server's offset, then bytes. */
  private async begin(): Promise<void> {
    const mine = ++this.run;
    this.stopper.abort();
    this.stopper = new AbortController();
    void this.upload?.abort(false).catch(() => undefined);
    this.piece = null;
    this.timeLeft.broke();

    if (this.needsReauthorisation && !(await this.reauthorise(mine))) return;

    let upload = this.build(mine);
    const previous = await upload.findPreviousUploads().catch(() => []);
    if (this.stale(mine)) return;
    if (!this.uploadUrl && previous[0]?.uploadUrl && previous[0].uploadUrl !== this.lostUrl && previous[0].uploadUrl !== this.closedUrl) {
      this.uploadUrl = previous[0].uploadUrl;
      upload = this.build(mine);
    }
    const known = previous.find((p) => p.uploadUrl === this.uploadUrl);
    if (known) upload.resumeFromPreviousUpload(known);
    for (const old of previous) {
      if (old !== known) void upload.options.urlStorage?.removeUpload(old.urlStorageKey)?.catch(() => undefined);
    }
    this.upload = upload;
    this.lastSign = Date.now();
    this.watchSilence();
    upload.start();
  }

  private stale(mine: number): boolean {
    return mine !== this.run || this.aborted || this.finished;
  }

  private build(mine: number): tus.Upload {
    const { file, endpoint, videoId } = this.opts;
    const upload: tus.Upload = new tus.Upload(file as File, {
      // Without an endpoint tus-js-client cannot answer a lost upload by silently starting a new one
      endpoint: this.uploadUrl ? null : endpoint,
      uploadUrl: this.uploadUrl ?? null,
      chunkSize: this.pieceBytes,
      retryDelays: null,
      storeFingerprintForResuming: true,
      removeFingerprintOnSuccess: true,
      fingerprint: async () => uploadFingerprint(file, videoId, this.opts.fileHash),
      ...(this.opts.fileReader ? { fileReader: this.opts.fileReader } : {}),
      ...(this.opts.urlStorage ? { urlStorage: this.opts.urlStorage } : {}),
      httpStack: this.httpStack,
      metadata: {
        filename: file.name,
        filetype: videoMimeTypeOf(file),
        ...(this.opts.metadata || {}),
        ...(this.opts.fileHash ? { filehash: this.opts.fileHash } : {}),
        tusSessionId: this.sessionId,
        videoId,
      },
      onBeforeRequest: async (req) => {
        this.requestLeft = false;
        const force = this.authStale;
        this.authStale = false;
        const authorization = await this.opts.getAuthorization(force);
        // A try that was given up while its token was fetched must not send beside the next one
        if (mine !== this.run && req.getMethod() !== 'DELETE') throw new Error('This try was given up');
        if (!authorization) throw new SignedOutError('Signed out');
        req.setHeader('Authorization', authorization);
        this.requestLeft = true;
        if (req.getMethod() === 'PATCH') this.pieceBegins(Number(req.getHeader('Upload-Offset')) || 0);
      },
      onAfterResponse: (req, res) => {
        if (this.stale(mine)) return;
        this.lastSign = Date.now();
        const ok = res.getStatus() >= 200 && res.getStatus() < 300;
        if (ok) this.unauthorised = 0;
        // A new upload: nothing of an earlier one is left
        if (ok && req.getMethod() === 'POST') {
          this.saved = 0;
          this.shown = 0;
        }
        if (ok && req.getMethod() === 'HEAD') this.serverHas(Number(res.getHeader('Upload-Offset')) || 0);
      },
      onUploadUrlAvailable: () => {
        if (this.stale(mine) || !upload.url || upload.url === this.uploadUrl) return;
        this.uploadUrl = upload.url;
        this.opts.onUploadUrl?.(upload.url);
      },
      onProgress: (sent, total) => {
        if (!this.stale(mine)) this.progressed(sent, total);
      },
      onChunkComplete: (_size, accepted) => {
        if (this.stale(mine)) return;
        this.pieceArrived(accepted);
        upload.options.chunkSize = this.pieceBytes;
      },
      onSuccess: () => {
        if (!this.stale(mine)) this.succeed();
      },
      onError: (error) => {
        void this.failed(mine, error);
      },
    });
    return upload;
  }

  /** The offset a HEAD answered. */
  private serverHas(offset: number): void {
    if (offset > this.saved) this.bytesAccepted(offset);
    // It can also be lower than before (the server lost a part): it goes on from there all the same
    this.saved = offset;
    if (this.sayGoingOn && offset > 0) this.opts.onGoingOn?.(offset);
    this.sayGoingOn = false;
    this.show(offset);
  }

  private bytesAccepted(offset: number): void {
    this.saved = offset;
    this.tries = 0;
    this.silences = 0;
    this.reauthorisations = 0;
    this.opts.onSaved?.(offset);
  }

  private pieceBegins(start: number): void {
    const now = Date.now();
    this.lastSign = now;
    this.memory.sending(now);
    this.piece = { start, size: Math.min(this.pieceBytes, this.opts.file.size - start), at: now, handed: 0, handedAfterWarmUp: null };
  }

  private progressed(sent: number, total: number): void {
    const now = Date.now();
    const piece = this.piece;
    const flowing = !!piece && sent - piece.start > piece.handed;
    if (piece) {
      const handed = sent - piece.start;
      if (handed > piece.handed) {
        this.lastSign = now;
        this.speed.add(handed - piece.handed, now);
        this.opts.line?.sent(handed - piece.handed, now);
        this.memory.sending(now);
        piece.handed = handed;
        if (now - piece.at >= FLOWING_AFTER_MS) this.setState('sending');
        if (piece.handedAfterWarmUp === null && now - piece.at >= PIECE_WARM_UP_MS) piece.handedAfterWarmUp = handed;
        if (this.tooLong(piece, now)) return;
      }
      this.show(Math.max(this.saved, sent - ARRIVES_WITHIN_BYTES), total);
    }
    const left = this.timeLeft.update(Math.max(this.saved, sent), total, now, flowing);
    if (this.state === 'sending') this.tellTimeLeft(left);
  }

  /** A piece this line needs minutes for: what was sent of it is given up, and it goes on in smaller ones. */
  private tooLong(piece: Piece, now: number): boolean {
    const elapsed = now - piece.at;
    if (elapsed < PIECE_JUDGED_AFTER_MS || piece.handedAfterWarmUp === null) return false;
    const speed = ((piece.handed - piece.handedAfterWarmUp) * 1000) / (elapsed - PIECE_WARM_UP_MS);
    if (speed <= 0 || ((piece.size - piece.handed) * 1000) / speed <= PIECE_TOO_LONG_MS) return false;
    const smaller = nextPieceBytes(this.pieceBytes, speed, this.memory.pieceSeconds(), this.limitsAt(speed));
    if (smaller > this.pieceBytes / 2) return false;
    this.pieceBytes = smaller;
    void this.begin();
    return true;
  }

  /** The last piece of a file is mostly waiting for the answer: on a good line it tells nothing about the line. */
  private waitedForTheFile(offset: number): boolean {
    return offset >= this.opts.file.size && (this.memory.speed() ?? 0) >= GOOD_BYTES_PER_SECOND;
  }

  private pieceArrived(offset: number): void {
    const now = Date.now();
    const piece = this.piece;
    if (piece && offset <= piece.start) {
      // Answered, but nothing was kept: ask again where it is, after a pause
      this.saved = offset;
      const mine = this.run;
      void this.upload?.abort(false).catch(() => undefined);
      void this.tryAgain(mine, false);
      return;
    }
    if (piece && offset - piece.start >= this.limits.min && !this.waitedForTheFile(offset)) {
      const speed = ((offset - piece.start) * 1000) / Math.max(1, now - piece.at);
      // The first piece measures an unknown line: the next one is at once what that speed allows
      const from = this.memory.speed() === null ? this.limits.max : this.pieceBytes;
      this.memory.resentBy(piece.at, offset - piece.start, now);
      this.memory.arrived(speed, now);
      this.pieceBytes = nextPieceBytes(from, speed, this.memory.pieceSeconds(), this.limitsAt(speed));
    }
    this.lastSign = now;
    this.timeLeft.arrived();
    this.bytesAccepted(offset);
    this.setState('sending');
    this.show(offset);
  }

  /** Never backwards: a piece sent again only repeats bytes already counted. */
  private show(bytes: number, total = this.opts.file.size): void {
    this.shown = Math.max(this.shown, bytes);
    this.opts.onProgress?.(this.shown, total);
  }

  private tellTimeLeft(step: UploadTimeLeft | null): void {
    if (step?.unit === this.timeLeftShown?.unit && step?.count === this.timeLeftShown?.count) return;
    this.timeLeftShown = step;
    this.opts.onTimeLeft?.(step);
  }

  private succeed(): void {
    this.finished = true;
    this.run++;
    this.quiet();
    this.saved = this.opts.file.size;
    this.opts.onSaved?.(this.saved);
    this.setState('sending');
    this.show(this.saved);
    this.opts.onSuccess?.();
  }

  private setState(state: UploadSendState): void {
    if (this.state === state) return;
    const reconnecting = this.isReconnecting();
    this.state = state;
    if (state !== 'sending') {
      this.sayGoingOn = true;
      this.timeLeft.broke();
      this.tellTimeLeft(null);
    }
    this.opts.onState?.(state);
    if (this.isReconnecting() !== reconnecting) this.opts.onReconnecting?.(this.isReconnecting());
  }

  private async failed(mine: number, error: Error): Promise<void> {
    if (this.stale(mine)) return;
    const { causingError, originalRequest } = error as Partial<tus.DetailedError>;
    const cause = causingError ?? error;
    if (cause instanceof SignedOutError) return this.waitForSignIn(mine);
    if (UNREADABLE.has(cause.name)) return this.stop(new UploadStopped('file', cause.message, cause));

    const status = failureStatus(error);
    // Nothing was asked of the server: a setting or the file itself is wrong, trying again changes nothing
    if (!status && !originalRequest) return this.stop(error);
    if (!status) {
      // The browser reports a file it can no longer read as a network error
      const unreadable = await this.fileProblem();
      if (this.stale(mine)) return;
      if (unreadable) return this.stop(new UploadStopped('file', unreadable.message, unreadable));
      // The answer to "create" was lost: the upload may exist, so the server is asked for it first
      if (this.requestLeft && originalRequest?.getMethod() === 'POST') this.needsReauthorisation = true;
    }
    switch (classifyTusFailure(status)) {
      case 'reauthorise': {
        if (this.reauthorisations >= MAX_REAUTHORISATIONS) return this.stop(error);
        // Only the question for the offset tells that the bytes are gone: a PATCH also answers 404 for a lost session
        if (status === 404 && originalRequest?.getMethod() === 'HEAD') this.lostUrl = this.uploadUrl;
        if (status === 410) this.closedUrl = this.uploadUrl;
        this.needsReauthorisation = true;
        return this.tryAgain(mine, false);
      }
      case 'fatal':
        return this.stop(status === 403 ? new UploadStopped('account', error.message, error) : error);
      default:
        if (this.unauthorised >= UNAUTHORISED_BEFORE_SIGN_IN) return this.waitForSignIn(mine);
        return this.tryAgain(mine, !status);
    }
  }

  /** `cut`: the connection broke (rather than an answer that says "later"). */
  private async tryAgain(mine: number, cut: boolean, silent = false): Promise<void> {
    if (cut && this.piece) {
      const now = Date.now();
      // A connection that only went silent was up until its last sign
      this.memory.broke(silent ? this.lastSign : now, now);
      const speed = this.memory.speed() ?? this.speed.speed(now);
      this.pieceBytes = pieceBytesAfterBreak(this.pieceBytes, speed, this.memory.pieceSeconds(), this.limitsAt(speed));
    }
    this.piece = null;
    this.stopSilenceWatch();
    const wait = retryWaitMs(this.tries, Math.random, cut);
    this.tries++;
    if (this.tries > TOLD_FROM_TRY || browserOffline()) this.setState('waiting');
    await this.sleep(wait, this.stopper.signal);
    if (!this.stale(mine)) await this.begin();
  }

  /** Signed out: nothing is lost, and it goes on as soon as there is a token again. */
  private async waitForSignIn(mine: number): Promise<void> {
    this.stopSilenceWatch();
    this.setState('signin');
    for (;;) {
      await this.sleep(SIGN_IN_CHECK_MS, this.stopper.signal);
      if (this.stale(mine)) return;
      const token = await this.opts.getAuthorization(true).catch(() => null);
      if (this.stale(mine)) return;
      if (token) break;
    }
    this.unauthorised = 0;
    this.tries = 0;
    await this.begin();
  }

  /** A new session for the same video. False: this try ends here (another one is planned, or it is over). */
  private async reauthorise(mine: number): Promise<boolean> {
    let result: ReauthoriseResult;
    try {
      result = await this.opts.reauthorise(this.opts.videoId);
    } catch (error) {
      if (this.stale(mine)) return false;
      logger.debug('[ResilientUpload] Could not ask for a new session yet', { videoId: this.opts.videoId, error });
      // Signed out looks the same from here: the token is asked for on its own
      const token = await this.opts.getAuthorization(true).catch(() => '');
      if (this.stale(mine)) return false;
      void (token === null ? this.waitForSignIn(mine) : this.tryAgain(mine, false));
      return false;
    }
    if (this.stale(mine)) return false;
    this.needsReauthorisation = false;
    this.reauthorisations++;
    if (result.kind === 'completed') {
      this.succeed();
      return false;
    }
    if (result.kind === 'gone') {
      this.stop(new UploadStopped(result.tooLong ? 'long' : 'deleted', result.message));
      return false;
    }
    this.sessionId = result.tusSessionId;
    if (result.minChunkSize && !chunkSizeOverride()) this.limits = pieceLimits(this.limits.max, result);
    const own = this.uploadUrl;
    if (own && own !== this.lostUrl && (own !== this.closedUrl || (result.tusUploadId && own.endsWith(`/${result.tusUploadId}`)))) return true;
    const url = grantedUploadUrl(this.opts.endpoint, result, { name: this.opts.file.name, size: this.opts.file.size, hash: this.opts.fileHash });
    // The provider no longer holds these bytes: the file starts again, in the same video
    if (own && own === this.lostUrl) logger.error('[ResilientUpload] Earlier upload gone at the provider; starting a new upload', { videoId: this.opts.videoId, url: own });
    this.uploadUrl = url === this.lostUrl ? undefined : url;
    if (this.uploadUrl) this.opts.onUploadUrl?.(this.uploadUrl);
    return true;
  }

  private stop(error: Error): void {
    this.aborted = true;
    this.run++;
    this.quiet();
    this.setState('sending');
    // Never dropped silently: the video is flagged for a re-upload (uploader notified, admins see it).
    // Not when the person is told the reason here: a deleted video, or a file they can choose again.
    if (!(error instanceof UploadStopped) || error.reason === 'account') {
      void Promise.resolve(this.opts.reportFailure?.(this.opts.videoId, error.message || 'Upload failed')).catch(() => undefined);
    }
    this.opts.onError?.(error);
  }

  private async fileProblem(): Promise<Error | null> {
    const { file, fileReader } = this.opts;
    if (fileReader || !('slice' in file)) return null;
    try {
      const at = Math.min(this.saved, Math.max(0, file.size - 1));
      await readBytes(file.slice(at, at + 1));
      return null;
    } catch (error) {
      return error instanceof Error || error instanceof DOMException ? (error as Error) : new Error('The file cannot be read');
    }
  }

  private listen(): void {
    this.stopListening?.();
    this.stopListening = onNetworkWake((reason) => {
      if (this.aborted || this.finished) return;
      if (reason === 'offline') this.setState(this.state === 'signin' ? 'signin' : 'waiting');
      if (reason === 'online' && this.silenceTimer) this.expectSignOfLife();
    });
  }

  /** The internet is back while a request from before is still open: it is probably dead. */
  private expectSignOfLife(): void {
    const mine = this.run;
    const seen = this.lastSign;
    setTimeout(() => {
      if (!this.stale(mine) && this.silenceTimer && this.lastSign === seen) void this.begin();
    }, SIGN_OF_LIFE_MS);
  }

  private watchSilence(): void {
    this.stopSilenceWatch();
    // At the speed until the last sign: measured on through the silence it would fall, and the limit grow with it
    const limitOf = () => {
      if (this.opts.silenceMs) return this.opts.silenceMs;
      if (!this.piece && this.uploadUrl) return questionSilenceLimitMs(this.silences);
      const { piece } = this;
      const speed = this.speed.speed(this.lastSign) ?? this.memory.speed();
      const limit = silenceLimitMs(piece?.size ?? this.pieceBytes, speed, this.silences);
      return piece && piece.start + piece.handed >= this.opts.file.size ? lastAnswerLimitMs(limit, speed) : limit;
    };
    this.silenceTimer = setInterval(() => {
      if (Date.now() - this.lastSign < limitOf()) return;
      this.silences++;
      // No answer to "create": the upload may exist, so the server is asked for it first
      if (!this.uploadUrl && this.requestLeft) this.needsReauthorisation = true;
      const mine = this.run;
      void this.upload?.abort(false).catch(() => undefined);
      void this.tryAgain(mine, true, true);
    }, Math.min(SILENCE_CHECK_MS, this.opts.silenceMs ?? SILENCE_CHECK_MS));
  }

  private stopSilenceWatch(): void {
    if (this.silenceTimer) clearInterval(this.silenceTimer);
    this.silenceTimer = null;
  }

  private quiet(): void {
    this.stopSilenceWatch();
    this.stopper.abort();
    this.stopListening?.();
    this.stopListening = null;
    this.tellTimeLeft(null);
  }
}
