import { isVideoMediaPublic, type VideoVisibilityFields } from './video-visibility';
/**
 * Video delivery on R2 + the Cloudflare CDN, side by side with Bunny (epic #687,
 * docs/media-delivery/R2-DELIVERY-PLAN.md). Shared by api-videos (enqueues jobs,
 * signs private URLs, owns the video record) and apps/media (transcodes, serves
 * /priv/).
 *
 * Bucket layout:  {pub|priv}/<videoId>/<rev>/master.m3u8 …
 * Public URL:     https://<media host>/pub/<videoId>/<rev>/master.m3u8         (R2 custom domain + Cache Rule)
 * Private URL:    https://<media host>/priv/<exp>.<sig>/<videoId>/<rev>/master.m3u8  (Worker checks the token)
 *
 * The token sits in the path, like Bunny's directory token, so every relative
 * URL inside the playlists carries it.
 */

export type MediaAccess = 'pub' | 'priv';

/** cancelled: an admin cancelled the job (videos admin → Delivery); the sweep never queues it again */
export type R2RenditionStatus = 'queued' | 'transcoding' | 'ready' | 'failed' | 'cancelled';

/** One rung of the HLS ladder as written to R2. */
export interface MediaRung {
	name: string;
	width: number;
	height: number;
	/** Peak cap given to the encoder (bits/s) */
	maxrate: number;
	/** Measured average over the whole rendition (bits/s) */
	bandwidth?: number;
	bytes?: number;
	segments?: number;
}

/** Where one rung of a running transcode is (the admin Processing card's chips). */
export type R2RungState = 'pending' | 'encoding' | 'uploading' | 'done' | 'failed';

export const R2_RUNG_STATES: readonly R2RungState[] = ['pending', 'encoding', 'uploading', 'done', 'failed'];

/** One rung's state while a job runs. `progress` is 0..1 (encoding: the shared one-pass figure; uploading: bytes of this rung). */
export interface R2RungProgress {
	name: string;
	state: R2RungState;
	progress?: number;
}

/** Compact form for the admin live channel: [name, state, progress?]. */
export type R2RungTuple = [string, R2RungState] | [string, R2RungState, number];

const RUNG_NAME = /^[0-9]{2,4}p$/;
/** At most this many rungs travel on events and records (the ladder has four). */
export const MAX_RUNGS = 8;

/** Bounded, validated rung states (from the container, an event or a live message). */
export function sanitizeRungs(input: unknown): R2RungProgress[] | undefined {
	if (!Array.isArray(input)) return undefined;
	const out: R2RungProgress[] = [];
	for (const raw of input.slice(0, MAX_RUNGS)) {
		const r = Array.isArray(raw) ? { name: raw[0], state: raw[1], progress: raw[2] } : (raw as Partial<R2RungProgress> | null);
		if (!r || typeof r.name !== 'string' || !RUNG_NAME.test(r.name) || !R2_RUNG_STATES.includes(r.state as R2RungState)) continue;
		const p = typeof r.progress === 'number' && Number.isFinite(r.progress) ? Math.round(Math.min(1, Math.max(0, r.progress)) * 1000) / 1000 : undefined;
		out.push({ name: r.name, state: r.state as R2RungState, ...(p !== undefined && (r.state === 'encoding' || r.state === 'uploading') ? { progress: p } : {}) });
	}
	return out;
}

/** Rungs as tuples for a live event, progress to two decimals: [['720p','uploading',0.4], …]. */
export function compactRungs(rungs: R2RungProgress[] | undefined): R2RungTuple[] | undefined {
	if (!rungs?.length) return undefined;
	return rungs.slice(0, MAX_RUNGS).map((r) => (typeof r.progress === 'number' ? [r.name, r.state, Math.round(r.progress * 100) / 100] : [r.name, r.state]));
}

/** Rung height from its name ("720p" → 720); NaN when the name carries none. */
export function rungHeight(name: string): number {
	const m = /(\d{2,4})p/i.exec(name);
	return m ? Number(m[1]) : Number.NaN;
}

/** Ascending by height (240p, 360p, … 1080p); names without a height last, in their order. */
export function sortByResolution<T>(items: readonly T[], nameOf: (item: T) => string): T[] {
	return items
		.map((item, i) => ({ item, i, h: rungHeight(nameOf(item)) }))
		.sort((a, b) => (Number.isNaN(a.h) ? Infinity : a.h) - (Number.isNaN(b.h) ? Infinity : b.h) || a.i - b.i)
		.map((x) => x.item);
}

/** Every non-finished rung failed (the attempt stopped). */
export function failRungs(rungs: R2RungProgress[] | undefined): R2RungProgress[] | undefined {
	return rungs?.map((r) => (r.state === 'done' ? r : { name: r.name, state: 'failed' }));
}

/** Timings and sizes the container reports with a finished job. */
export interface TranscodeResult {
	rungs: MediaRung[];
	/** Objects written and their total size */
	objects: number;
	bytes: number;
	durationSeconds: number;
	source: { width: number; height: number; durationSeconds: number; bytes: number; codec?: string; hasAudio: boolean; /** What the source's colours were and what was done (container/colour.mjs) */ colour?: SourceColour; /** Bunny file it was read from: original, play_1080p.mp4 … */ file?: string };
	timings: { downloadMs: number; transcodeMs: number; uploadMs: number; totalMs: number };
	thumbnail: string;
	/** Candidate JPEGs committed alongside the completed rendition */
	thumbnailChoices?: string[];
	/** A legacy backfill writes immutable stills into their own private prefix. */
	thumbnailChoicesRev?: string;
	preview?: string;
	/** One progressive MP4 remuxed from a rung (D-SEO-11: public videos' contentUrl) */
	mp4?: { file: string; rung: string; width: number; height: number; bytes: number };
	/** Pre-publication review media (video-review.ts ReviewMediaManifest), when the job asked for it */
	review?: { manifestKey?: string; failed?: boolean };
	/**
	 * D11: the job had renditions the creator encoded in desktop Studio. `used` when they passed every
	 * check and were published as they are; otherwise the server encoded and `reason` says why.
	 */
	prebuilt?: PrebuiltOutcome;
}

/**
 * The container's word on pre-encoded renditions. Refused: `reason`, the rendition (`rung`) and, when it
 * is known, where (`at`: a staged file such as 720p/stream.mp4, or a rung and step such as "720p: decode").
 * An unexpected failure (`error`) also keeps its message (`detail`, scrubbed) (#2557).
 */
export interface PrebuiltOutcome {
	used: boolean;
	reason?: PrebuiltRejection;
	rung?: string;
	at?: string;
	detail?: string;
}
/** Longest `detail` and `at` kept on the record. */
export const PREBUILT_DETAIL_MAX = 200;
export const PREBUILT_AT_MAX = 120;

/**
 * A source's colours as its file says them, and what the transcode did: `as_is` (SDR BT.709 already),
 * `convert` (SDR in another matrix, range or gamut) or `hlg` / `pq` (HDR, tone mapped). What is published
 * is always SDR BT.709.
 */
export const SOURCE_COLOUR_KINDS = ['as_is', 'convert', 'hlg', 'pq'] as const;
export interface SourceColour {
	kind: (typeof SOURCE_COLOUR_KINDS)[number];
	transfer?: string;
	primaries?: string;
	matrix?: string;
}

/** Why the server encoded instead of using the creator's renditions (apps/media/container/prebuilt.mjs). */
export const PREBUILT_REJECTIONS = [
	'rungs_mismatch',
	'file_missing',
	'playlist_names',
	'playlist_header',
	'playlist_not_vod',
	'playlist_features',
	'playlist_init',
	'playlist_extinf',
	'playlist_empty',
	'playlist_duplicates',
	// Single-file renditions: byte ranges that do not tile the file from byte 0 to its end, or a file
	// above PREBUILT_LIMITS.maxSingleFileBytes
	'playlist_byterange',
	'byte_ranges',
	'file_too_large',
	'no_video',
	'video_codec',
	'pixel_format',
	// HDR tags or metadata on a rung; or a rung in other colours than SDR BT.709 (container/colour.mjs)
	'hdr',
	'colour',
	'size',
	'audio',
	'segment_length',
	'duration',
	'keyframes',
	'bitrate',
	'decode',
	// Valid files that do not show or sound like the source (frames / loudness compared)
	'content_mismatch',
	'audio_mismatch',
	'error',
] as const;
export type PrebuiltRejection = (typeof PREBUILT_REJECTIONS)[number];

/**
 * The steps of the pre-encode check the container names in `PrebuiltOutcome.at` (apps/media/container/server.mjs
 * usePrebuilt): alone (`verify`) or after a rung (`720p: decode`). A staged file is named by its path instead.
 */
export const PREBUILT_STEPS = ['probe', 'decode', 'verify', 'compare', 'master'] as const;
export type PrebuiltStep = (typeof PREBUILT_STEPS)[number];

/** Where a transcode attempt was when it failed. */
export type TranscodeStage = 'start' | 'fetch_source' | 'probe' | 'encode' | 'stills' | 'upload' | 'container';

/** What we know about a failed attempt: stored on the record, shown on the Errors page and the admin badge. */
export interface TranscodeFailure {
	stage: TranscodeStage;
	/** e.g. the rungs being encoded: "360p,480p,720p,1080p" */
	stageDetail?: string;
	/** e.g. source_unavailable, container_stopped, "ffmpeg exited 1" */
	error: string;
	attempt: number;
	/** Attempt start → failure */
	elapsedMs: number;
	at: string;
	source?: { file?: string; bytes?: number };
	/** Container exit code and stop reason, when the container stopped */
	exitCode?: number;
	stopReason?: string;
	instanceId?: string;
	/** Last ≤ 20 FFmpeg stderr lines, tokens and URLs stripped */
	stderrTail?: string[];
	/** A file that went to R2 in parts (above one PUT) and failed or was going up: where it stopped */
	multipart?: TranscodeMultipartState;
}

export const MULTIPART_STATES = ['creating', 'create_failed', 'uploading', 'completing', 'complete', 'aborted', 'abort_failed'] as const;

/**
 * A multipart upload of the container (apps/media/container/multipart.mjs): the file (e.g.
 * "1080p/stream.mp4"), its size, the part size, parts sent of all, the part that failed, and the state:
 * aborted (no parts left in R2), abort_failed (the Worker aborts it when the attempt ends) or the step
 * it was on.
 */
export interface TranscodeMultipartState {
	file: string;
	state: (typeof MULTIPART_STATES)[number];
	bytes: number;
	partBytes: number;
	parts: number;
	partsDone: number;
	failedPart?: number;
	uploadId?: string;
}

/** A multipart state as reported, or undefined when malformed (never trusted as is). */
export function sanitizeMultipartState(raw: unknown): TranscodeMultipartState | undefined {
	const m = raw as Partial<TranscodeMultipartState> | null;
	if (!m || typeof m !== 'object' || typeof m.file !== 'string' || !(MULTIPART_STATES as readonly string[]).includes(String(m.state))) return undefined;
	const count = (v: unknown, max: number) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max ? v : undefined);
	const bytes = count(m.bytes, Number.MAX_SAFE_INTEGER);
	const partBytes = count(m.partBytes, 5 * 1024 ** 3);
	const parts = count(m.parts, 10_000);
	const partsDone = count(m.partsDone, 10_000);
	if (bytes === undefined || partBytes === undefined || parts === undefined || partsDone === undefined || partsDone > parts) return undefined;
	const failedPart = count(m.failedPart, 10_000);
	return {
		file: scrubMediaText(m.file, 80),
		state: m.state as TranscodeMultipartState['state'],
		bytes, partBytes, parts, partsDone,
		...(failedPart ? { failedPart } : {}),
		...(typeof m.uploadId === 'string' && m.uploadId ? { uploadId: scrubMediaText(m.uploadId, 200) } : {}),
	};
}

export const SOURCE_CONTAINERS = ['mp4', 'matroska', 'avi', 'wav', 'ogg', 'flac', 'mp3_aac', 'mpegts', 'zeros', 'too_short', 'unknown'] as const;
export const SOURCE_STREAM_KINDS = ['video', 'audio', 'cover', 'subtitle', 'other'] as const;

/**
 * What the container saw in the source of a failed job (apps/media/container/source-facts.mjs): tells an
 * audio file from a damaged or half-written one. Kept in media_jobs (admin only), never on the video record.
 */
export interface TranscodeSourceFacts {
	bytes: number;
	/** From the first bytes */
	container: (typeof SOURCE_CONTAINERS)[number];
	/** Zero bytes in the first and last MB, 0..100 */
	zeroStartPercent: number;
	zeroEndPercent: number;
	/** SHA-256 of the whole file (hex) */
	sha256: string;
	/** ffprobe's format and streams; absent when it could not read the file */
	format?: string;
	streams?: { kind: (typeof SOURCE_STREAM_KINDS)[number]; codec: string }[];
	durationSeconds?: number;
}

/** A well-formed copy of what the container sent (or media_jobs stores); null when it is not one. */
export function sanitizeSourceFacts(value: unknown): TranscodeSourceFacts | null {
	const v = value as Partial<Record<keyof TranscodeSourceFacts, unknown>> | null;
	if (!v || typeof v !== 'object') return null;
	const amount = (x: unknown, max: number) => (typeof x === 'number' && Number.isFinite(x) ? Math.min(max, Math.max(0, x)) : 0);
	const word = (x: unknown, max: number) => String(x ?? '').replace(/[^A-Za-z0-9_,.-]/g, '').slice(0, max);
	if (typeof v.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(v.sha256)) return null;
	const container = SOURCE_CONTAINERS.find((c) => c === v.container) ?? 'unknown';
	return {
		bytes: amount(v.bytes, Number.MAX_SAFE_INTEGER),
		container,
		zeroStartPercent: amount(v.zeroStartPercent, 100),
		zeroEndPercent: amount(v.zeroEndPercent, 100),
		sha256: v.sha256,
		...(word(v.format, 40) ? { format: word(v.format, 40) } : {}),
		...(Array.isArray(v.streams)
			? { streams: v.streams.slice(0, 12).map((s: { kind?: unknown; codec?: unknown } | null) => ({ kind: SOURCE_STREAM_KINDS.find((k) => k === s?.kind) ?? ('other' as const), codec: word(s?.codec, 24) || 'unknown' })) }
			: {}),
		...(amount(v.durationSeconds, 1e7) ? { durationSeconds: Math.round(amount(v.durationSeconds, 1e7)) } : {}),
	};
}

export type SourceVerdict = 'has_video' | 'audio_only' | 'half_written' | 'unreadable';

/** Why a video could not be made, as the creator reads it (en + ar in the apps; the stored reason is English) */
/** too_long: longer than the uploader's plan allows (#1429), measured from the file itself (Bunny's length or the transcoder's probe) */
export const UPLOAD_ISSUE_CODES = ['source_changed', 'audio_only', 'half_written', 'unreadable', 'colour_unsupported', 'too_long'] as const;
export type UploadIssueCode = (typeof UPLOAD_ISSUE_CODES)[number];
export const isUploadIssueCode = (code: unknown): code is UploadIssueCode => (UPLOAD_ISSUE_CODES as readonly unknown[]).includes(code);

/** What a source most likely is. A media file is never mostly zeros at either end; one still being copied is. */
export function sourceVerdict(f: Pick<TranscodeSourceFacts, 'container' | 'streams' | 'zeroStartPercent' | 'zeroEndPercent'>): SourceVerdict {
	if (f.container === 'zeros' || f.zeroStartPercent >= 50 || f.zeroEndPercent >= 50) return 'half_written';
	if (f.streams?.some((s) => s.kind === 'video')) return 'has_video';
	return f.streams?.some((s) => s.kind === 'audio') ? 'audio_only' : 'unreadable';
}

/** Remove anything that could carry a credential: Bunny tokens, query strings, API keys, full URLs. */
export function scrubMediaText(text: string, max = 300): string {
	return text
		.replace(/bcdn_token=[^&/\s]+/gi, 'bcdn_token=…')
		.replace(/([?&](token|expires|token_path|sig|signature|key|X-API-Key)=)[^&\s]+/gi, '$1…')
		.replace(/(x-api-key|authorization|accesskey)\s*[:=]\s*\S+/gi, '$1: …')
		.replace(/https?:\/\/([^/\s]+)[^\s]*/gi, 'https://$1/…')
		.replace(/\/priv\/[^/\s]+\//g, '/priv/…/')
		.slice(0, max);
}

/** Bounded, scrubbed copy of a failure (what the record and the Errors page store). */
export function sanitizeFailure(f: TranscodeFailure): TranscodeFailure {
	const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
	return {
		stage: f.stage,
		...(f.stageDetail ? { stageDetail: scrubMediaText(f.stageDetail, 80) } : {}),
		error: scrubMediaText(String(f.error ?? 'failed'), 300),
		attempt: n(f.attempt) ?? 1,
		elapsedMs: Math.max(0, Math.round(n(f.elapsedMs) ?? 0)),
		at: String(f.at ?? new Date().toISOString()),
		...(f.source ? { source: { ...(f.source.file ? { file: scrubMediaText(f.source.file, 40) } : {}), ...(n(f.source.bytes) !== undefined ? { bytes: n(f.source.bytes) } : {}) } } : {}),
		...(n(f.exitCode) !== undefined ? { exitCode: n(f.exitCode) } : {}),
		...(f.stopReason ? { stopReason: scrubMediaText(f.stopReason, 120) } : {}),
		...(f.instanceId ? { instanceId: scrubMediaText(f.instanceId, 80) } : {}),
		...(Array.isArray(f.stderrTail) && f.stderrTail.length ? { stderrTail: f.stderrTail.slice(-20).map((l) => scrubMediaText(String(l), 240)) } : {}),
		...(sanitizeMultipartState(f.multipart) ? { multipart: sanitizeMultipartState(f.multipart) } : {}),
	};
}

/**
 * How long a transcode attempt took to start (apps/media Transcoder.launch), all in ms:
 * - dispatchMs: queued (api-videos) → the Transcoder starts the attempt (queue delivery, any wait
 *   for a free slot); absent for a retry
 * - readyMs: → the container is up and listening (a cold start boots it; a warm one reuses it)
 * - acceptMs: → the container accepted the job (its pipeline starts: fetch and probe the source)
 * - ffmpegMs: → the container reports FFmpeg running (after the probe); arrives with a second event
 * - cold: the container was not running before this attempt
 */
export interface TranscodeStartup {
	cold: boolean;
	readyMs: number;
	acceptMs: number;
	dispatchMs?: number;
	ffmpegMs?: number;
}

const startupMs = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 86_400_000 ? Math.round(v) : undefined);

/** A startup report as sent, or null when it is malformed (never trusted as is). */
export function sanitizeStartup(raw: unknown): TranscodeStartup | null {
	const r = raw as Partial<TranscodeStartup> | null;
	if (!r || typeof r !== 'object' || typeof r.cold !== 'boolean') return null;
	const readyMs = startupMs(r.readyMs);
	const acceptMs = startupMs(r.acceptMs);
	if (readyMs === undefined || acceptMs === undefined) return null;
	const dispatchMs = startupMs(r.dispatchMs);
	const ffmpegMs = startupMs(r.ffmpegMs);
	return { cold: r.cold, readyMs, acceptMs, ...(dispatchMs !== undefined ? { dispatchMs } : {}), ...(ffmpegMs !== undefined ? { ffmpegMs } : {}) };
}

/** A completed R2 rendition. Older kept renditions may only have a rev and access. */
export interface R2Rendition {
	rev: string;
	access: MediaAccess;
	result?: TranscodeResult;
	readyAt?: string;
	moving?: { to: MediaAccess; jobId: string; at: string };
}

export interface RetiredR2Rendition {
	rev: string;
	access: MediaAccess;
	deleteAfter: number;
	/** A blurred version: unlike a clear one it may stay in the public folder until `deleteAfter` */
	blurred?: true;
}

/** The R2 side of a video record (api-videos). `r2PlayUrl` is derived from it. */
export interface VideoR2State extends R2Rendition {
	status: R2RenditionStatus;
	jobId: string;
	attempts: number;
	queuedAt: string;
	startedAt?: string;
	failedAt?: string;
	error?: string;
	/** Who cancelled it (status cancelled) */
	cancelledBy?: string;
	/** Who replaced the video's file, until the new one is live: they are not told of it themselves (AUN-958) */
	replacedBy?: string;
	/**
	 * Times the media sweep found this video's job stuck and queued it again (api-videos r2-delivery.ts sweepMedia).
	 * Carried over only by the sweep's own re-queue; past MAX_SWEEP_REQUEUES the job is marked failed (stalled).
	 */
	sweeps?: number;
	/** Seconds the container ran (all attempts), for cost per video-minute */
	containerSeconds?: number;
	instanceType?: string;
	/** 0..1 while transcoding */
	progress?: number;
	/**
	 * When the transcoder last reported progress. The media sweep reads it as word from a job, so a long
	 * attempt (apps/media attemptLimitMs, up to 24 h) is not taken for stuck while it reports.
	 */
	progressAt?: string;
	/** Per-rung state of the current attempt (all done once ready) */
	rungs?: R2RungProgress[];
	/** The latest failed attempt (kept after a later attempt succeeds, for the history) */
	failure?: TranscodeFailure;
	/** How long the latest attempt took to start (TranscodeStartup) */
	startup?: TranscodeStartup;
	/** The published copy kept until the replacement can be served, including after failure. */
	previous?: R2Rendition;
	thumbnailChoicesJob?: ThumbnailChoicesJobState;
	/** Superseded revisions kept for previously issued playback URLs. */
	retired?: RetiredR2Rendition[];
}

type R2PlaybackState = Partial<R2Rendition> & { status?: string; previous?: R2Rendition };

/** The completed rendition available at the video's current access. */
export function shownR2(video: VideoVisibilityFields & { r2?: R2PlaybackState }): R2Rendition | undefined {
	const { r2 } = video;
	const access = isVideoMediaPublic(video) ? 'pub' : 'priv';
	const current = r2?.status === 'ready' && r2.rev && r2.access ? r2 as R2Rendition : undefined;
	const previous = r2?.previous?.rev ? r2.previous : undefined;
	if (current?.access === access) return current;
	if (previous?.access === access) return previous;
	// A public video can still use signed URLs while its private copy is being moved.
	if (previous?.access === 'priv') return previous;
	if (current?.access === 'priv') return current;
	return undefined;
}

export interface ThumbnailChoicesStatus {
	status: 'missing' | 'queued' | 'ready' | 'failed' | 'ineligible';
	error?: string;
}

export interface ThumbnailChoicesJobState {
	jobId: string;
	status: 'queued' | 'failed';
	at: string;
	error?: string;
}

export interface ThumbnailChoicesJob {
	kind: 'thumbnail-choices';
	videoId: string;
	jobId: string;
	rev: string;
	access: MediaAccess;
	rung: string;
	durationSeconds: number;
}

export function isThumbnailChoicesJob(value: unknown): value is ThumbnailChoicesJob {
	const job = value as Partial<ThumbnailChoicesJob> | null;
	return job?.kind === 'thumbnail-choices'
		&& typeof job.videoId === 'string' && isMediaVideoId(job.videoId)
		&& typeof job.jobId === 'string' && /^[0-9a-f]{32}$/.test(job.jobId)
		&& typeof job.rev === 'string' && isMediaRev(job.rev)
		&& (job.access === 'pub' || job.access === 'priv')
		&& typeof job.rung === 'string' && /^(?:360|480|720|1080)p$/.test(job.rung)
		&& typeof job.durationSeconds === 'number' && Number.isFinite(job.durationSeconds) && job.durationSeconds > 0;
}

/** Backfill images stay private and survive a rendition's visibility move. */
export function thumbnailChoicesBackfillRev(jobId: string): string {
	return `cb${jobId.slice(0, 30)}`;
}

export interface ThumbnailChoicesReport {
	job: ThumbnailChoicesJob;
	files?: string[];
	error?: string;
}

/** Message on the transcode queue (api-videos → apps/media). */
export interface TranscodeJobMessage {
	kind: 'transcode';
	videoId: string;
	jobId: string;
	rev: string;
	access: MediaAccess;
	/** Upload complete (or retry) time, for time-to-playable */
	queuedAt: string;
	reason: 'upload' | 'retry' | 'sweep' | 'backfill' | 'audio';
	/** Pre-publication review: also extract frames and audio to MEDIA_PRIVATE review/<videoId>/<rev>/ (video-review.ts) */
	review?: import('./video-review').ReviewExtractionOptions;
	/** D11: renditions the creator pre-encoded, staged in MEDIA_PRIVATE (prebuiltStagingPrefix); verified before use */
	prebuilt?: { stagingId: string; rungs: string[] };
	/** The file's SHA-256 as the importer read it: a kept original that is not this file is not transcoded (source_changed) */
	sha256?: string;
	/** A server-rendered edit or its retained original. Resolved only in private R2. */
	studioSource?: import('./studio-export').StudioSourceChoice;
	/** The uploader's plan limit on length (#1429): a longer source fails after the probe (`too_long`) */
	maxDurationSeconds?: number;
}

/** A plan length limit a job may carry: whole seconds, 1 s to 100 h. */
export const isJobMaxDuration = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 360_000;

export const SOURCE_SHA256 = /^[0-9a-f]{64}$/;

/** Event the media worker posts back to api-videos (service binding). */
export interface TranscodeJobEvent {
	videoId: string;
	jobId: string;
	type: 'started' | 'progress' | 'ready' | 'failed';
	at: string;
	attempt: number;
	/** 0..1 */
	progress?: number;
	/** progress and failed: per-rung state */
	rungs?: R2RungProgress[];
	containerSeconds?: number;
	instanceType?: string;
	result?: TranscodeResult;
	error?: string;
	/** failed only: true when no retry will follow */
	final?: boolean;
	/** failed only: where and why */
	failure?: TranscodeFailure;
	/** failed only: what the container saw in the source */
	sourceFacts?: TranscodeSourceFacts;
	/** started only: how long the attempt took to start */
	startup?: TranscodeStartup;
}

/**
 * Remux-only job on the transcode queue (the public MP4 backfill, #1182): makes the progressive MP4
 * of a rendition that is already ready, from its own rung's segments. No encode, no new rev, and
 * playback never notices. The container picks the rung the way a transcode does (480p, else 360p).
 */
export interface Mp4JobMessage {
	kind: 'mp4';
	videoId: string;
	jobId: string;
	/** The ready rendition's rev and access: the MP4 goes beside its segments */
	rev: string;
	access: MediaAccess;
	rungs: { name: string; width: number; height: number }[];
	queuedAt: string;
	/** The backfill run that sent it */
	runId?: string;
}

export function isMp4JobMessage(body: unknown): body is Mp4JobMessage {
	const b = body as Partial<Mp4JobMessage> | null;
	return (
		!!b &&
		b.kind === 'mp4' &&
		typeof b.videoId === 'string' &&
		SAFE_ID.test(b.videoId) &&
		typeof b.rev === 'string' &&
		SAFE_REV.test(b.rev) &&
		typeof b.jobId === 'string' &&
		(b.access === 'pub' || b.access === 'priv') &&
		Array.isArray(b.rungs) &&
		b.rungs.length > 0 &&
		b.rungs.length <= MAX_RUNGS &&
		b.rungs.every((r) => !!r && SAFE_FILE.test(String(r.name)) && Number.isFinite(r.width) && Number.isFinite(r.height))
	);
}

/** What apps/media reports when a remux-only job ends (POST /internal/media/mp4). */
export interface Mp4JobEvent {
	videoId: string;
	jobId: string;
	rev: string;
	access: MediaAccess;
	type: 'ready' | 'failed';
	at: string;
	mp4?: TranscodeResult['mp4'];
	error?: string;
	containerSeconds?: number;
}

const SAFE_FILE = /^[A-Za-z0-9._-]{1,64}$/;

/** The MP4 part of a result, or undefined when anything about it is off. */
export function sanitizeMp4(input: unknown): TranscodeResult['mp4'] | undefined {
	const m = input as Partial<NonNullable<TranscodeResult['mp4']>> | null;
	if (!m || typeof m.file !== 'string' || !SAFE_FILE.test(m.file) || !m.file.endsWith('.mp4')) return undefined;
	if (typeof m.rung !== 'string' || !SAFE_FILE.test(m.rung)) return undefined;
	const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
	const width = n(m.width);
	const height = n(m.height);
	const bytes = n(m.bytes);
	if (width === null || height === null || bytes === null || bytes === 0) return undefined;
	return { file: m.file, rung: m.rung, width, height, bytes };
}

export const MEDIA_ACCESS_FOR =(visibility: { isPublic?: boolean; visibility?: string } | null | undefined): MediaAccess => {
	if (!visibility) return 'priv';
	if (visibility.visibility) return visibility.visibility === 'public' ? 'pub' : 'priv';
	return visibility.isPublic === false ? 'priv' : 'pub';
};

// Production, retained legacy library, and the library shared by QA and stage.
const BUNNY_MEDIA_HOSTS = new Set([
	'vz-25839d05-80d.b-cdn.net',
	'vz-215a1ffd-a5a.b-cdn.net',
	'vz-cb79844a-c5d.b-cdn.net',
]);

export function isBunnyMediaHost(hostname: string): boolean {
	return BUNNY_MEDIA_HOSTS.has(hostname);
}

const SAFE_ID = /^[A-Za-z0-9-]{8,64}$/;
const SAFE_REV = /^[a-z0-9]{8,32}$/;

export function isMediaVideoId(id: string): boolean {
	return SAFE_ID.test(id);
}
export function isMediaRev(rev: string): boolean {
	return SAFE_REV.test(rev);
}

/** A new random rev (16 hex chars, 64 bits) for one transcode. */
export function newMediaRev(): string {
	let out = '';
	for (const b of crypto.getRandomValues(new Uint8Array(8))) out += b.toString(16).padStart(2, '0');
	return out;
}

/** R2 key prefix of one rendition set (no trailing slash). */
export function mediaPrefix(access: MediaAccess, videoId: string, rev: string): string {
	return `${access}/${videoId}/${rev}`;
}

/**
 * D11: where desktop Studio's pre-encoded renditions wait (MEDIA_PRIVATE) until the transcode job
 * verifies them; deleted when the job ends. `<prefix><rung>/index.m3u8` with `stream.mp4` (one
 * byte-range file) or `init.mp4`, `seg_00001.m4s` …; `<prefix>audio/…` for a shared audio rendition.
 * A file above PREBUILT_LIMITS.maxFileBytes is staged in parts (prebuiltPartKey).
 */
export function prebuiltStagingPrefix(videoId: string, stagingId: string): string {
	return `staging/${videoId}/${stagingId}/`;
}

/** The ladder's rung names (apps/media/container/ladder.mjs RUNGS); pre-encoded rungs must be among them. */
export const PREBUILT_RUNG_NAMES = ['360p', '480p', '720p', '1080p'] as const;

/**
 * The shared audio rendition a pre-encoded upload may carry beside video-only rungs, as the server's
 * own encode does (apps/media/container/ladder.mjs AUDIO_RENDITION): `audio/index.m3u8` + its file.
 */
export const PREBUILT_AUDIO_RENDITION = 'audio';

/** The one byte-range file of a single-file rendition (ladder.mjs STREAM_FILE). */
export const PREBUILT_SINGLE_FILE = 'stream.mp4';

/**
 * Where part `n` (1-based) of a staged file above PREBUILT_LIMITS.maxFileBytes waits. Parts are never
 * read on their own: the media Worker's staging.internal serves the file as the parts joined in order.
 */
export function prebuiltPartKey(videoId: string, stagingId: string, path: string, n: number): string {
	return `${prebuiltStagingPrefix(videoId, stagingId)}_parts/${path}/${String(n).padStart(5, '0')}`;
}

/** How many parts a staged file of `bytes` goes up in (1 when it fits in one PUT), and the size of part `n`. */
export function prebuiltParts(bytes: number): { count: number; size: (n: number) => number } {
	const per = PREBUILT_LIMITS.partBytes;
	const count = bytes > PREBUILT_LIMITS.maxFileBytes ? Math.ceil(bytes / per) : 1;
	return { count, size: (n) => (count === 1 ? bytes : n < count ? per : bytes - per * (count - 1)) };
}

/** Limits of one pre-encoded upload (POST /api/videos/:id/renditions). */
export const PREBUILT_LIMITS = {
	/** Files across all rungs (a 6-hour 1080p video is about 14,500 segments) */
	maxFiles: 16_000,
	/** One file in one PUT (segments are 6 s; 32 MiB is far above 1080p at its cap) */
	maxFileBytes: 32 * 1024 * 1024,
	/**
	 * A single-file rendition's `stream.mp4` (every segment of the rung in one byte-range file) may be
	 * this large (ladder.mjs STREAM_FILE_MAX_BYTES): any length the total allows, since the container
	 * publishes a file above one R2 PUT in parts (multipart.mjs). Above maxFileBytes it is staged in
	 * parts of partBytes (`?part=1` …), the last one shorter.
	 */
	maxSingleFileBytes: 40 * 1024 * 1024 * 1024,
	partBytes: 32 * 1024 * 1024,
	/** All files together */
	maxTotalBytes: 40 * 1024 * 1024 * 1024,
	/** A staged upload not finished and used within this long is deleted */
	staleAfterMs: 48 * 60 * 60 * 1000,
} as const;

/** The video record's pre-encoded upload while it is staged (cleared when the transcode takes it). */
export interface PrebuiltUploadState {
	stagingId: string;
	/** uploading: files going up; ready: every file is there; queued: handed to the transcode job */
	status: 'uploading' | 'ready' | 'queued';
	rungs: string[];
	files: number;
	bytes: number;
	createdAt: string;
	/** What encoded it on the creator's computer, e.g. "VideoToolbox", "Media Foundation (NVENC)" */
	encoder?: string;
}

/** A staging id: 16 hex chars, like a rev. */
export function isPrebuiltStagingId(id: string): boolean {
	return /^[a-f0-9]{16}$/.test(id);
}

/** Whether a TranscodeJobMessage's `prebuilt` is well formed (rung names, staging id). */
export function isPrebuiltRef(p: unknown): p is { stagingId: string; rungs: string[] } {
	const x = p as { stagingId?: unknown; rungs?: unknown } | null;
	return (
		!!x &&
		typeof x.stagingId === 'string' &&
		isPrebuiltStagingId(x.stagingId) &&
		Array.isArray(x.rungs) &&
		x.rungs.length > 0 &&
		x.rungs.length <= MAX_RUNGS &&
		x.rungs.every((r) => typeof r === 'string' && /^[A-Za-z0-9_-]{1,16}$/.test(r))
	);
}

/** Every key of a video, in both prefixes, starts with one of these. */
export function mediaVideoPrefixes(videoId: string): string[] {
	return [`pub/${videoId}/`, `priv/${videoId}/`];
}

export const MEDIA_MASTER = 'master.m3u8';
export const MEDIA_THUMBNAIL = 'thumb.jpg';
export const THUMBNAIL_CHOICE_COUNT = 5;
export const THUMBNAIL_CHOICE_FILE = /^choice_[1-5]\.jpg$/;
export const MEDIA_PREVIEW = 'preview.webp';
export const MEDIA_MP4 = 'video.mp4';
export const MEDIA_MANIFEST = 'manifest.json';

/**
 * R2 key of a public video's stable MP4 (D-SEO-11), `pub/<id>/<rev>/<file>`, or null. The one rule
 * behind the watch page's VideoObject contentUrl (api-videos publicMp4Url) and the video sitemap's
 * `<video:content_loc>` (search payload `mp4Path`): a ready rendition under pub/ whose transcode made
 * the MP4; never private, unlisted, hidden or removed videos (their media is under priv/ or gone).
 */
export function publicMp4Path(video: { id?: unknown; r2?: unknown; isPublic?: unknown; isDeleted?: unknown; isHidden?: unknown }): string | null {
	const r2 = shownR2(video as VideoVisibilityFields & { r2?: R2PlaybackState });
	if (r2?.access !== 'pub') return null;
	const file = r2.result?.mp4?.file;
	const id = video.id;
	if (typeof id !== 'string' || typeof r2.rev !== 'string' || typeof file !== 'string') return null;
	if (!MEDIA_PATH_PART.test(id) || !MEDIA_PATH_PART.test(r2.rev) || !SAFE_FILE.test(file)) return null;
	return `pub/${id}/${r2.rev}/${file}`;
}

/** A public MP4 key as publicMp4Path makes it, for re-checking one read back from storage */
export const PUBLIC_MP4_PATH = /^pub\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9._-]{1,64}$/;
const MEDIA_PATH_PART = /^[A-Za-z0-9_-]{1,64}$/;

/** Signed URLs live 6 h, rounded up to the hour, so a URL is stable (cacheable) for an hour. */
export const MEDIA_TOKEN_TTL_SECONDS = 6 * 60 * 60;

export function mediaTokenExpiry(nowSeconds: number = Math.floor(Date.now() / 1000)): number {
	return Math.ceil((nowSeconds + MEDIA_TOKEN_TTL_SECONDS) / 3600) * 3600;
}

function base64Url(bytes: ArrayBuffer): string {
	let binary = '';
	for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hmac(key: string, data: string): Promise<string> {
	const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(data));
	return base64Url(sig).slice(0, 32);
}

/** Path token for everything under priv/<videoId>/<rev>/ until `expires` (unix seconds). */
export async function mediaToken(key: string, videoId: string, rev: string, expires: number): Promise<string> {
	return `${expires}.${await hmac(key, `priv/${videoId}/${rev}/:${expires}`)}`;
}

/** Constant-time check of a path token; false when expired or malformed. */
export async function verifyMediaToken(key: string, token: string, videoId: string, rev: string, nowSeconds: number = Math.floor(Date.now() / 1000)): Promise<boolean> {
	const m = /^(\d{10})\.([A-Za-z0-9_-]{32})$/.exec(token);
	if (!m) return false;
	const expires = Number(m[1]);
	if (!(expires > nowSeconds) || expires > nowSeconds + MEDIA_TOKEN_TTL_SECONDS + 3600) return false;
	const want = await hmac(key, `priv/${videoId}/${rev}/:${expires}`);
	const got = m[2]!;
	let diff = 0;
	for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
	return diff === 0;
}

/**
 * File token for exactly one file under priv/<videoId>/<rev>/ (a still frame on a card, in a
 * listing). Unlike the folder token it never opens the playlist or segments: "f" prefix, its own
 * HMAC domain, and the media Worker checks the file it was issued for.
 */
export async function mediaFileToken(key: string, videoId: string, rev: string, file: string, expires: number): Promise<string> {
	return `f${expires}.${await hmac(key, `file:priv/${videoId}/${rev}/${file}:${expires}`)}`;
}

/** Constant-time check of a file token for `file`; false when expired, malformed or for another file. */
export async function verifyMediaFileToken(key: string, token: string, videoId: string, rev: string, file: string, nowSeconds: number = Math.floor(Date.now() / 1000)): Promise<boolean> {
	const m = /^f(\d{10})\.([A-Za-z0-9_-]{32})$/.exec(token);
	if (!m) return false;
	const expires = Number(m[1]);
	if (!(expires > nowSeconds) || expires > nowSeconds + MEDIA_TOKEN_TTL_SECONDS + 3600) return false;
	const want = await hmac(key, `file:priv/${videoId}/${rev}/${file}:${expires}`);
	const got = m[2]!;
	let diff = 0;
	for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
	return diff === 0;
}

/** Signed URL of one private still (the frame): a file token, never the folder's. */
export async function mediaFrameUrl(host: string, videoId: string, rev: string, key: string, expires: number = mediaTokenExpiry(), file: string = MEDIA_THUMBNAIL): Promise<string> {
	return `https://${host}/priv/${await mediaFileToken(key, videoId, rev, file, expires)}/${videoId}/${rev}/${file}`;
}

/** Play URL of a rendition set; private ones need the signing key. */
export async function mediaPlayUrl(
	host: string,
	access: MediaAccess,
	videoId: string,
	rev: string,
	file: string = MEDIA_MASTER,
	sign?: { key: string; expires?: number },
): Promise<string> {
	if (access === 'pub') return `https://${host}/pub/${videoId}/${rev}/${file}`;
	if (!sign?.key) throw new Error('A private media URL needs the signing key');
	const token = await mediaToken(sign.key, videoId, rev, sign.expires ?? mediaTokenExpiry());
	return `https://${host}/priv/${token}/${videoId}/${rev}/${file}`;
}

/** Parse /priv/<token>/<videoId>/<rev>/<rest…> (the Worker side). */
export function parsePrivatePath(pathname: string): { token: string; videoId: string; rev: string; rest: string } | null {
	const m = /^\/priv\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/.exec(pathname);
	if (!m) return null;
	const [, token, videoId, rev, rest] = m as unknown as [string, string, string, string, string];
	if (!isMediaVideoId(videoId) || !isMediaRev(rev)) return null;
	if (rest.split('/').some((p) => p === '' || p === '.' || p === '..')) return null;
	if (!/^[A-Za-z0-9_./-]{1,200}$/.test(rest)) return null;
	return { token, videoId, rev, rest };
}

/** Max length (in Unicode code points) of a sanitized Web download filename stem (before `.mp4`). */
export const DOWNLOAD_FILENAME_MAX_STEM = 80;

function isBidiFormatChar(code: number): boolean {
	return (
		code === 0x061c || // ARABIC LETTER MARK
		code === 0x200e || // LEFT-TO-RIGHT MARK
		code === 0x200f || // RIGHT-TO-LEFT MARK
		(code >= 0x202a && code <= 0x202e) || // LRE, RLE, PDF, LRO, RLO
		(code >= 0x2066 && code <= 0x2069) // LRI, RLI, FSI, PDI
	);
}

function stripUnsafeFilenameChars(input: string): string {
	let out = '';
	for (const ch of input) {
		const code = ch.charCodeAt(0);
		// Strip ASCII C0/DEL control characters (incl. CR, LF, NUL), Unicode bidi/format controls, and header/path delimiters
		if (code <= 0x1f || code === 0x7f || isBidiFormatChar(code)) continue;
		if (ch === '"' || ch === '\\' || ch === '/' || ch === ';') continue;
		out += ch;
	}
	return out;
}

const PATH_TRAVERSAL_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

function trimDotsAndSpaces(input: string): string {
	let start = 0;
	let end = input.length;
	while (start < end && (input[start] === '.' || /\s/.test(input[start]!))) start++;
	while (end > start && (input[end - 1] === '.' || /\s/.test(input[end - 1]!))) end--;
	return input.slice(start, end);
}

/**
 * Derive a safe UTF-8 `<stem>.mp4` filename from a video title or decoded URL segment (Epic 14, E14-D6).
 * Strips control chars (`0x00–0x1F`, `0x7F`), Unicode bidi/format overrides, `"`, `\`, `/`, `;`,
 * rejects path-traversal `..` segments while preserving ordinary titles containing ellipses,
 * clamps the stem to <= 80 Unicode characters, and falls back to `<videoId>.mp4`.
 */
export function sanitizeDownloadFilename(raw: string | null | undefined, videoId: string, requireMp4Ext = false): string {
	const fallback = `${videoId}.mp4`;
	if (typeof raw !== 'string') return fallback;
	if (PATH_TRAVERSAL_SEGMENT.test(raw)) return fallback;
	const stripped = stripUnsafeFilenameChars(raw).replace(/\s+/g, ' ').trim();
	if (!stripped) return fallback;
	let stem = stripped;
	if (stem.toLowerCase().endsWith('.mp4')) {
		stem = stem.slice(0, -4);
	} else if (requireMp4Ext) {
		return fallback;
	}
	// Collapse any run of 2+ dots (e.g. ellipsis "Part 1... Intro") so no `..` survives while keeping the title.
	stem = trimDotsAndSpaces(stem.replace(/\.{2,}/g, '.'));
	if (!stem) return fallback;
	const chars = Array.from(stem);
	const clamped = trimDotsAndSpaces(chars.slice(0, DOWNLOAD_FILENAME_MAX_STEM).join(''));
	return clamped ? `${clamped}.mp4` : fallback;
}

/** Build the Web Download attachment URL `https://<host>/dl/<videoId>/<rev>/<encoded-filename>.mp4`. */
export function buildDownloadAttachmentUrl(host: string, videoId: string, rev: string, title?: string | null): string {
	const filename = sanitizeDownloadFilename(title, videoId, false);
	return `https://${host}/dl/${videoId}/${rev}/${encodeURIComponent(filename)}`;
}

/**
 * Parse `/dl/<videoId>/<rev>/<filename>` on the media Worker edge (Epic 14, E14-D6).
 * Validates `videoId` and `rev`, URL-decodes `:filename` **exactly once** (falling back to `<videoId>.mp4`
 * on invalid percent-encoding), and defensively re-sanitizes the decoded filename.
 */
export function parseDownloadPath(pathname: string): { videoId: string; rev: string; filename: string } | null {
	const m = /^\/dl\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(pathname);
	if (!m) return null;
	const [, videoId, rev, rawFilename] = m as unknown as [string, string, string, string];
	if (!isMediaVideoId(videoId) || !isMediaRev(rev)) return null;
	let decoded: string;
	try {
		decoded = decodeURIComponent(rawFilename);
	} catch {
		return { videoId, rev, filename: `${videoId}.mp4` };
	}
	return { videoId, rev, filename: sanitizeDownloadFilename(decoded, videoId, true) };
}

/**
 * Build a safe `Content-Disposition: attachment` header with both an ASCII fallback `filename="..."`
 * and an RFC 5987 UTF-8 `filename*=UTF-8''...` parameter (Wiki E14 §5.2).
 *
 * When fewer than 3 ASCII alphanumeric characters remain in the stem (e.g. pure Arabic titles),
 * the ASCII fallback uses `<videoId>.mp4` while `filename*` preserves the full sanitized UTF-8 title.
 */
export function buildContentDispositionAttachment(sanitizedFilename: string, videoId: string): string {
	const safe = sanitizeDownloadFilename(sanitizedFilename, videoId, true);
	const stem = safe.slice(0, -4);
	const asciiStem = trimDotsAndSpaces(
		stem
			.replace(/[^A-Za-z0-9._ -]/g, '')
			.replace(/\s+/g, ' '),
	);
	const asciiAlnumCount = (asciiStem.match(/[A-Za-z0-9]/g) ?? []).length;
	const asciiFilename = asciiAlnumCount >= 3 ? `${asciiStem}.mp4` : `${videoId}.mp4`;
	const rfc5987 = encodeURIComponent(safe).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
	return `attachment; filename="${asciiFilename}"; filename*=UTF-8''${rfc5987}`;
}

/** Content type by file name, for R2 writes and the /priv/ edge. */
export function mediaContentType(name: string): string {
	const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
	switch (ext) {
		case 'm3u8':
			return 'application/vnd.apple.mpegurl';
		case 'm4s':
			return 'video/iso.segment';
		case 'mp4':
			return 'video/mp4';
		case 'm4a':
			return 'audio/mp4';
		case 'ts':
			return 'video/mp2t';
		case 'jpg':
		case 'jpeg':
			return 'image/jpeg';
		case 'webp':
			return 'image/webp';
		case 'json':
			return 'application/json';
		case 'vtt':
			return 'text/vtt';
		default:
			return 'application/octet-stream';
	}
}

/**
 * Cache lifetime by file. Nothing changes under one rev, but a video that turns
 * private is moved out of the public bucket: without a CDN purge token its
 * public copies would stay at the edge for their whole TTL, so the TTL is a day
 * (a day of R2 reads per colo per segment is still negligible).
 */
export const MEDIA_MAX_EDGE_TTL_SECONDS = 24 * 60 * 60;

export function mediaCacheControl(name: string): string {
	if (name.endsWith('.m3u8')) return 'public, max-age=300';
	if (name.endsWith(MEDIA_MANIFEST)) return 'no-store';
	return `public, max-age=${MEDIA_MAX_EDGE_TTL_SECONDS}`;
}

// ---------------------------------------------------------------------------
// Delivery switch (admin setting per environment)
// ---------------------------------------------------------------------------

export type DeliveryMode = 'bunny' | 'r2' | 'split';
export type DeliveryAssign = 'video' | 'view';

export interface DeliverySettings {
	mode: DeliveryMode;
	/** split only: share of plays (or videos) from R2, 0..100 */
	r2Percent: number;
	assign: DeliveryAssign;
	/** Transcode new uploads to R2 (dual write); off stops new jobs only */
	transcode: boolean;
	updatedAt?: string;
	updatedBy?: string;
}

export const DEFAULT_DELIVERY_SETTINGS: DeliverySettings = { mode: 'bunny', r2Percent: 10, assign: 'video', transcode: true };

export function normaliseDeliverySettings(input: Partial<DeliverySettings> | null | undefined): DeliverySettings {
	const s = { ...DEFAULT_DELIVERY_SETTINGS, ...(input ?? {}) };
	const mode: DeliveryMode = s.mode === 'r2' || s.mode === 'split' ? s.mode : 'bunny';
	const assign: DeliveryAssign = s.assign === 'view' ? 'view' : 'video';
	const pct = Math.round(Number(s.r2Percent));
	return {
		mode,
		assign,
		r2Percent: Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : DEFAULT_DELIVERY_SETTINGS.r2Percent,
		transcode: s.transcode !== false,
		...(s.updatedAt ? { updatedAt: s.updatedAt } : {}),
		...(s.updatedBy ? { updatedBy: s.updatedBy } : {}),
	};
}

/** Stable bucket 0..99 for a key (FNV-1a), the same on server and client. */
export function deliveryBucket(key: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < key.length; i++) {
		h ^= key.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0) % 100;
}

/**
 * Which source a play gets. `drawKey` is the video id (assign=video) or a
 * per-view random id (assign=view). Not ready on R2 → Bunny, always.
 */
export function pickDeliverySource(settings: DeliverySettings, r2Ready: boolean, drawKey: string): 'bunny' | 'r2' {
	if (!r2Ready || settings.mode === 'bunny') return 'bunny';
	if (settings.mode === 'r2') return 'r2';
	return deliveryBucket(drawKey) < settings.r2Percent ? 'r2' : 'bunny';
}

/** Where one play comes from. The API chooses; players only play the URL they were given. */
export type PlaybackSource = 'bunny' | 'r2';

/**
 * Why a player gave up on R2 and asked the API for Bunny
 * (GET /api/videos/:id/playback?exclude=r2&reason=<code>, and the QoE beacon's fallbackReason).
 */
export const PLAYBACK_FALLBACK_REASONS = ['manifest_4xx', 'manifest_5xx', 'network', 'cors', 'decode', 'unsupported', 'stall_timeout', 'other'] as const;
export type PlaybackFallbackReason = (typeof PLAYBACK_FALLBACK_REASONS)[number];

export function isPlaybackFallbackReason(value: unknown): value is PlaybackFallbackReason {
	return typeof value === 'string' && (PLAYBACK_FALLBACK_REASONS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Originals: the upload as received, kept in al-ummah-now-media-originals[-env]
// (docs/media-delivery/ORIGINALS.md). One object per TUS PATCH, keyed by offset.
// ---------------------------------------------------------------------------

export const ORIGINALS_PREFIX = 'src/';

export function originalPrefix(videoId: string): string {
	return `${ORIGINALS_PREFIX}${videoId}/`;
}
export function originalManifestKey(videoId: string): string {
	return `${originalPrefix(videoId)}manifest.json`;
}
export function originalPartKey(videoId: string, uploadId: string, offset: number): string {
	return `${originalPrefix(videoId)}${uploadId}/${String(Math.max(0, Math.floor(offset))).padStart(15, '0')}`;
}

export interface OriginalPart {
	key: string;
	offset: number;
	size: number;
}

export interface OriginalManifest {
	uploadId: string;
	size: number;
	parts: number;
	/** Verified objects for this upload. Older manifests omit the index. */
	partIndex?: Pick<OriginalPart, 'key' | 'size'>[];
	completedAt: string;
}

/** Parts of one upload id from a bucket listing (keys …/<uploadId>/<offset>). */
export function partsFromKeys(objects: { key: string; size: number }[], videoId: string, uploadId: string): OriginalPart[] {
	const prefix = `${originalPrefix(videoId)}${uploadId}/`;
	return objects
		.filter((o) => o.key.startsWith(prefix) && /^\d{15,16}$/.test(o.key.slice(prefix.length)))
		.map((o) => ({ key: o.key, offset: Number(o.key.slice(prefix.length)), size: o.size }))
		.filter((part) => Number.isSafeInteger(part.offset))
		.sort((a, b) => a.offset - b.offset);
}

/** Do the parts cover [0, size) with no gap? Overlaps (a resumed PATCH) are fine. */
export function partsCover(parts: OriginalPart[], size: number): { complete: boolean; firstGapAt?: number } {
	let covered = 0;
	for (const p of parts) {
		if (p.offset > covered) return { complete: false, firstGapAt: covered };
		covered = Math.max(covered, p.offset + p.size);
		if (covered >= size) return { complete: true };
	}
	return size <= 0 ? { complete: true } : { complete: false, firstGapAt: covered };
}

/**
 * Which part byte ranges make up [start, end] (inclusive) of the original, in order,
 * each byte taken once (later parts only fill what earlier ones did not).
 */
export function planOriginalRange(parts: OriginalPart[], start: number, end: number): { key: string; from: number; to: number }[] {
	const out: { key: string; from: number; to: number }[] = [];
	let pos = start;
	for (const p of parts) {
		if (pos > end) break;
		const pEnd = p.offset + p.size - 1;
		if (pEnd < pos || p.offset > pos) {
			if (p.offset > pos) return out; // a gap: the caller treats the original as unusable
			continue;
		}
		const to = Math.min(pEnd, end);
		out.push({ key: p.key, from: pos - p.offset, to: to - p.offset });
		pos = to + 1;
	}
	return out;
}
