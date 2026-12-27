/**
 * Transcode job state and decisions (pure; tested in test/jobs.test.ts). The
 * Transcoder Durable Object (transcoder.ts) keeps one JobState per video.
 */
import { isBunnyMediaHost, reviewMediaPrefix, type ReviewExtractionOptions, type TranscodeStartup } from '@al-ummah/shared-types';
import { mediaPrefix, prebuiltStagingPrefix, sanitizeRungs, scrubOpsText, startFailureReason, type MediaAccess, type R2RungProgress, type TranscodeFailure, type TranscodeJobMessage, type TranscodeResult, type TranscodeStartFailure, type TranscoderJobView } from '@al-ummah/shared-types';
import { brandHostSet, type Brand } from '@al-ummah/tenancy';
import { foundNoContainer, isContainerCapacityError } from './container-start';

/** Plain words for a start failure (shared with the admin's troubleshooting panel, media-troubleshoot.ts). */
export { startFailureReason };

export const MAX_ATTEMPTS = 3;

/**
 * A job that could not start (container start failed, capacity full): the queue redelivers it after
 * these delays (seconds, per failed delivery). Short, because a start failure is either passing (a
 * rollout, capacity) and should resume as soon as it clears, or a broken image that only a release
 * fixes; the old 60 s doubling to 15 min left jobs waiting minutes after the cause was gone
 * (2026-11-15: 2.7 min of pure backoff after the fixed image rolled out).
 */
export const START_RETRY_DELAYS = [15, 30, 60, 120, 300, 300, 300, 300];
/** Deliveries before a job that never started is given up and reported (queue max_retries 8 + the first). */
export const START_MAX_DELIVERIES = START_RETRY_DELAYS.length + 1;

/** What the consumer does after a delivery could not start its job. */
export function startRetry(attempts: number): { giveUp: false; delaySeconds: number } | { giveUp: true } {
	if (attempts >= START_MAX_DELIVERIES) return { giveUp: true };
	return { giveUp: false, delaySeconds: START_RETRY_DELAYS[Math.min(Math.max(1, attempts), START_RETRY_DELAYS.length) - 1]! };
}

/**
 * Failures that are the platform's, not the job's: a launch lost to a restart, a container restarted
 * under the job, or stopped by SIGTERM (a deploy's rollout). They retry soon and do not use up the
 * job's attempts, up to INFRA_RETRY_LIMIT in a row (so a real loop still ends). Exit code 0 is one of
 * them: the job server never ends by itself, and it is what the container class reports for a
 * container that was gone when a deploy replaced its object.
 */
export const INFRA_RETRY_LIMIT = 6;
export const INFRA_RETRY_SECONDS = 15;
export function isInfraFailure(error: string, exitCode?: number): boolean {
	if (error === 'launch_lost' || error === 'container_restarted') return true;
	if (/^launch: .*(new version rollout|exit code: (0|143)\b|container_stopping)/.test(error)) return true;
	return error === 'container_stopped' && (exitCode === 143 || exitCode === 0);
}
/**
 * Cloudflare had no container to give for a job's next attempt: it waits as START_RETRY_DELAYS says, then
 * every 5 minutes, about two hours in all, without using up an attempt. Then it fails for good, which
 * raises the admin's item (Transcode again).
 */
export const CAPACITY_RETRY_LIMIT = 27;
/** No word from the container for this long while it runs → treat as dead. */
export function describeContainerStop(exitCode?: number, reason?: string): string {
	if (exitCode === 137) return `${reason ?? 'Container stopped'} (SIGKILL; possible memory limit)`;
	if (exitCode === 143) return `${reason ?? 'Container stopped'} (SIGTERM)`;
	if (exitCode !== undefined) return `${reason ?? 'Container process exited'} (code ${exitCode})`;
	return reason ?? 'Container stopped without an exit code';
}

export const SILENCE_LIMIT_MS = 20 * 60 * 1000;
/**
 * Time one attempt may take before it is stopped, scaled with the probed source length: a fixed
 * allowance for the download, upload and stills, plus encode time per source second, kept between
 * a floor and a ceiling. Before the probe (or when it found no length) the floor applies. A 40 GB
 * 4K source of 3-4 h encodes slower than real time on a standard-4 container, so the old fixed 4 h
 * failed it three times; stuck jobs are still caught by SILENCE_LIMIT_MS, not by this.
 */
export const ATTEMPT_LIMIT_MS = 4 * 60 * 60 * 1000;
export const ATTEMPT_LIMIT_MAX_MS = 24 * 60 * 60 * 1000;
export const ATTEMPT_OVERHEAD_MS = 60 * 60 * 1000;
/** Wall time allowed per second of source (4K on standard-4 runs well under 1x) */
export const ATTEMPT_MS_PER_SOURCE_SECOND = 4 * 1000;
export function attemptLimitMs(sourceSeconds: number | undefined): number {
	if (!(typeof sourceSeconds === 'number' && Number.isFinite(sourceSeconds) && sourceSeconds > 0)) return ATTEMPT_LIMIT_MS;
	const scaled = ATTEMPT_OVERHEAD_MS + sourceSeconds * ATTEMPT_MS_PER_SOURCE_SECOND;
	return Math.min(ATTEMPT_LIMIT_MAX_MS, Math.max(ATTEMPT_LIMIT_MS, Math.round(scaled)));
}
/** The probed length from the container's 'started' event, or undefined when it is not a usable number. */
export function probedSourceSeconds(source: unknown): number | undefined {
	const seconds = (source as { durationSeconds?: unknown } | null | undefined)?.durationSeconds;
	return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}
export const WATCHDOG_SECONDS = 60;
/**
 * A launch that never got the container's answer within this long is lost: the Durable Object or
 * its container was restarted mid-start (a `wrangler deploy` restarts both). Cold starts take
 * well under a minute; image pulls after a deploy a few.
 */
export const LAUNCH_LIMIT_MS = 5 * 60 * 1000;

/**
 * stopping: a failed attempt is being torn down (its container's stop is ours, not a crash);
 * cancelled: an admin cancelled it (videos admin → Delivery), never retried
 */
export type JobStatus = 'running' | 'stopping' | 'waiting_retry' | 'ready' | 'failed' | 'cancelled';

export interface JobState {
	studioSource?: TranscodeJobMessage['studioSource'];
	videoId: string;
	jobId: string;
	rev: string;
	access: MediaAccess;
	prefix: string;
	queuedAt: string;
	reason: TranscodeJobMessage['reason'];
	status: JobStatus;
	attempt: number;
	/** Current attempt's container start (ms) */
	attemptStartedAt: number;
	/** When the container accepted this attempt (POST /jobs answered, or it reported in); unset while starting */
	launchedAt?: number;
	/** How this attempt started (Transcoder.launch; FFmpeg's time added when the container reports it) */
	startup?: TranscodeStartup;
	lastSeenAt: number;
	progress: number;
	/** Per-rung state from the container's latest progress event */
	rungs?: R2RungProgress[];
	/** Container seconds of finished attempts */
	priorSeconds: number;
	/** Platform failures in a row (isInfraFailure); they do not count as attempts */
	infraRetries?: number;
	/** When this attempt gave the windows up and began again as one pass (ms): its time counts from there */
	onePassAt?: number;
	/** Encode windows saved for the next attempt (workPrefix), as the container last said */
	savedWindows?: number;
	/** The most there were when an attempt failed: more than that now is progress (savedMore) */
	savedAtFailure?: number;
	/** Starts in a row that found no container (CAPACITY_RETRY_LIMIT); a start that worked clears it */
	capacityWaits?: number;
	/** The pending retry was for a platform failure: it keeps the attempt number */
	retryKeepsAttempt?: boolean;
	/** When the scheduled retry runs (ms), while waiting_retry */
	nextRetryAt?: number;
	error?: string;
	result?: TranscodeResult;
	/** The latest failed attempt, as reported */
	failure?: TranscodeFailure;
	/** Bounded snapshot of the active attempt, kept in case the process disappears. */
	diagnostics?: Pick<TranscodeFailure, 'stage' | 'stageDetail' | 'source' | 'stderrTail'>;
	finishedAt?: number;
	/** Pre-publication review: also extract frames and audio under `reviewPrefix` (MEDIA_PRIVATE) */
	review?: ReviewExtractionOptions;
	reviewPrefix?: string;
	/** D11: the creator's pre-encoded renditions to verify (and their MEDIA_PRIVATE staging prefix) */
	prebuilt?: { stagingId: string; rungs: string[]; prefix: string };
	/** What the kept original must hash to (an import) */
	sha256?: string;
	/** The uploader's plan limit on length (#1429): the container refuses a longer source */
	maxDurationSeconds?: number;
	/** The source's probed length (s), from the container's 'started' event; sets the attempt limit (attemptLimitMs) */
	sourceSeconds?: number;
}

const iso = (ms: number | undefined) => (ms && Number.isFinite(ms) ? new Date(ms).toISOString() : null);

/** The job as the admin's troubleshooting panel sees it (GET /internal/jobs/:videoId). */
export function jobView(job: JobState): TranscoderJobView {
	return {
		jobId: job.jobId,
		status: job.status,
		attempt: job.attempt,
		maxAttempts: job.error === 'source_unavailable' ? SOURCE_WAIT_ATTEMPTS : MAX_ATTEMPTS,
		attemptStartedAt: iso(job.attemptStartedAt),
		launchedAt: iso(job.launchedAt),
		lastSeenAt: iso(job.lastSeenAt),
		nextRetryAt: job.status === 'waiting_retry' ? iso(job.nextRetryAt) : null,
		progress: Number.isFinite(job.progress) ? job.progress : null,
		error: job.error ? scrubOpsText(job.error).slice(0, 300) : null,
	};
}

/**
 * A delivery of `jobId` could not start (container start failed, capacity full): what the
 * Transcoder keeps so the admin sees attempt n of max, the next try and why. Pure.
 */
export function startFailureNote(jobId: string, error: string, deliveries: number, now: number): TranscodeStartFailure {
	const next = startRetry(deliveries);
	return {
		jobId,
		deliveries,
		maxDeliveries: START_MAX_DELIVERIES,
		reason: startFailureReason(error),
		error: scrubOpsText(error).slice(0, 300),
		at: new Date(now).toISOString(),
		nextRetryAt: next.giveUp ? null : new Date(now + next.delaySeconds * 1000).toISOString(),
	};
}

/** A cancelled job's stand-in when it never started, so a later delivery of it is a duplicate. */
export function cancelledJob(msg: Pick<TranscodeJobMessage, 'videoId' | 'jobId' | 'rev' | 'access' | 'queuedAt'>, now: number): JobState {
	return { ...newJob({ kind: 'transcode', reason: 'retry', ...msg }, now), status: 'cancelled', error: 'cancelled', finishedAt: now };
}

export function newJob(msg: TranscodeJobMessage, now: number): JobState {
	return {
		videoId: msg.videoId,
		jobId: msg.jobId,
		rev: msg.rev,
		access: msg.access,
		prefix: mediaPrefix(msg.access, msg.videoId, msg.rev),
		queuedAt: msg.queuedAt,
		reason: msg.reason,
		status: 'running',
		attempt: 1,
		attemptStartedAt: now,
		lastSeenAt: now,
		progress: 0,
		priorSeconds: 0,
		...(msg.sha256 ? { sha256: msg.sha256 } : {}),
		...(msg.maxDurationSeconds ? { maxDurationSeconds: msg.maxDurationSeconds } : {}),
		...(msg.studioSource ? { studioSource: msg.studioSource } : {}),
		...(msg.review ? { review: msg.review, reviewPrefix: reviewMediaPrefix(msg.videoId, msg.rev) } : {}),
		...(msg.prebuilt ? { prebuilt: { ...msg.prebuilt, prefix: prebuiltStagingPrefix(msg.videoId, msg.prebuilt.stagingId) } } : {}),
	};
}

/** A staged pre-encoded file the container may read: <rendition>/<file> of this job's renditions (rungs and the shared `audio`), nothing else. */
export function stagedKey(prebuilt: { rungs: string[]; prefix: string }, rel: string): string | null {
	const m = /^([A-Za-z0-9_-]{1,16})\/([A-Za-z0-9._-]{1,64})$/.exec(rel);
	if (!m || !prebuilt.rungs.includes(m[1]!) || m[2] === '.' || m[2] === '..') return null;
	return `${prebuilt.prefix}${rel}`;
}

/**
 * A running attempt whose launch was lost: no container ever took it and nothing was heard for
 * LAUNCH_LIMIT_MS. Jobs saved before `launchedAt` existed count as launched while they report in
 * (lastSeenAt), so a real running transcode is never mistaken for a lost one.
 */
export function launchLost(job: JobState, now: number): boolean {
	return job.status === 'running' && !job.launchedAt && now - job.attemptStartedAt > LAUNCH_LIMIT_MS && now - job.lastSeenAt > LAUNCH_LIMIT_MS;
}

/**
 * What a delivered queue message means for the job this video already has. The same job again is
 * a duplicate, unless its launch was lost (the queue redelivers when the consumer died mid-start).
 */
export function onMessage(current: JobState | undefined, msg: TranscodeJobMessage, now: number = Date.now()): 'start' | 'duplicate' | 'supersede' | 'relaunch' {
	if (!current) return 'start';
	if (current.jobId === msg.jobId) return launchLost(current, now) ? 'relaunch' : 'duplicate';
	return current.status === 'running' || current.status === 'stopping' || current.status === 'waiting_retry' ? 'supersede' : 'start';
}

export function containerSeconds(job: JobState, now: number): number {
	const current = job.status === 'running' ? Math.max(0, now - job.attemptStartedAt) / 1000 : 0;
	return Math.round(job.priorSeconds + current);
}

/** After an attempt failed: retry (with delay) or give up. Fatal errors (no source, no video stream) never retry. */
/**
 * No source yet: Bunny's CDN never serves /original, so the transcode reads Bunny's MP4
 * fallback, which exists only once Bunny has encoded. Wait for it in 5-minute steps, up
 * to 2 h (api-videos also re-queues the job when Bunny reports the encode finished).
 */
export const SOURCE_WAIT_ATTEMPTS = 24;

/** An attempt that never got a container (Transcoder.retry's `launch: …`). */
const isCapacityFailure = (error: string): boolean => error.startsWith('launch: ') && isContainerCapacityError(error);

/**
 * The attempt saved more of the encode than any before it. The next one goes on from there, so it does not
 * use up an attempt however often that happens: the windows of a video are finite, so this ends.
 */
export const savedMore = (job: Pick<JobState, 'savedWindows' | 'savedAtFailure'>): boolean => (job.savedWindows ?? 0) > (job.savedAtFailure ?? 0);

/** A failure of this attempt would be the job's last (onFailure): it is encoded in one pass, never in windows. */
export const lastAttempt = (job: Pick<JobState, 'attempt'>): boolean => job.attempt >= MAX_ATTEMPTS;

export function onFailure(job: JobState, error: string, fatal: boolean, infra = false): { retry: false } | { retry: true; delaySeconds: number; keepsAttempt?: boolean; cause?: 'capacity' | 'infra' } {
	if (fatal) return { retry: false };
	if (isCapacityFailure(error)) {
		const waits = job.capacityWaits ?? 0;
		if (waits >= CAPACITY_RETRY_LIMIT) return { retry: false };
		return { retry: true, delaySeconds: START_RETRY_DELAYS[Math.min(waits, START_RETRY_DELAYS.length - 1)]!, keepsAttempt: true, cause: 'capacity' };
	}
	if (infra && (savedMore(job) || (job.infraRetries ?? 0) < INFRA_RETRY_LIMIT)) return { retry: true, delaySeconds: INFRA_RETRY_SECONDS, keepsAttempt: true, cause: 'infra' };
	if (error === 'source_unavailable') return job.attempt >= SOURCE_WAIT_ATTEMPTS ? { retry: false } : { retry: true, delaySeconds: 300 };
	if (savedMore(job)) return { retry: true, delaySeconds: 60, keepsAttempt: true };
	if (lastAttempt(job)) return { retry: false };
	return { retry: true, delaySeconds: 60 * job.attempt * job.attempt };
}

/** Watchdog verdict for a running job given what /status said (null = container unreachable, 'gone' = none is running). */
export function watchdogVerdict(
	job: JobState,
	status: { status: string; error?: string; result?: TranscodeResult; jobId?: string } | 'gone' | null,
	now: number,
): { kind: 'ok' } | { kind: 'ready'; result: TranscodeResult } | { kind: 'failed'; error: string; fatal: boolean } {
	if (job.status !== 'running') return { kind: 'ok' };
	if (now - (job.onePassAt ?? job.attemptStartedAt) > attemptLimitMs(job.sourceSeconds)) return { kind: 'failed', error: 'attempt_timeout', fatal: false };
	// It took the job and is no longer there. Before that a start may still be under way (launchLost below)
	if (status === 'gone') {
		if (job.launchedAt) return { kind: 'failed', error: 'container_restarted', fatal: false };
		status = null;
	}
	if (status && status.jobId === job.jobId) {
		if (status.status === 'ready' && status.result) return { kind: 'ready', result: status.result };
		if (status.status === 'failed') return { kind: 'failed', error: status.error || 'container_failed', fatal: false };
		return { kind: 'ok' };
	}
	// Started but never taken by a container (restarted mid-launch): retry now, not after the silence limit
	if (launchLost(job, now)) return { kind: 'failed', error: 'launch_lost', fatal: false };
	if (status && status.status === 'idle' && now - job.attemptStartedAt > 2 * 60 * 1000) {
		// A restarted container (it lost the job)
		return { kind: 'failed', error: 'container_restarted', fatal: false };
	}
	if (now - job.lastSeenAt > SILENCE_LIMIT_MS) return { kind: 'failed', error: 'container_silent', fatal: false };
	return { kind: 'ok' };
}

/**
 * The one line a running job's first watchdog run in a fresh object writes (#2204). A deploy resets
 * every Durable Object; the job lives on in storage and the watchdog alarm picks it up. This says
 * what happened to it, so a job that did not carry on after a deploy shows in the logs:
 * - resumed: the container still runs this job and reports to the new object
 * - finished: the container finished while the object was down; it is completed now
 * - restarting: the container lost the job (or its launch); a new attempt starts, not counted
 *   against the job's attempts when the platform caused it (isInfraFailure)
 * - failed: a real failure found on the way (the failure path retries or gives up as usual)
 */
export function resumeNote(
	job: Pick<JobState, 'videoId' | 'jobId' | 'attempt' | 'attemptStartedAt' | 'lastSeenAt'>,
	verdict: ReturnType<typeof watchdogVerdict>,
	now: number,
): { videoId: string; jobId: string; attempt: number; outcome: 'resumed' | 'finished' | 'restarting' | 'failed'; reason?: string; runningForS: number; silentForS: number } {
	const outcome = verdict.kind === 'ok' ? 'resumed' : verdict.kind === 'ready' ? 'finished' : isInfraFailure(verdict.error) ? 'restarting' : 'failed';
	return {
		videoId: job.videoId,
		jobId: job.jobId,
		attempt: job.attempt,
		outcome,
		...(verdict.kind === 'failed' ? { reason: verdict.error } : {}),
		runningForS: Math.round((now - job.attemptStartedAt) / 1000),
		silentForS: Math.round((now - job.lastSeenAt) / 1000),
	};
}

/**
 * A later watchdog run already scheduled? Reads @cloudflare/containers' own schedule table
 * (`container_schedules`, time in seconds); any read problem counts as "none", so the caller
 * schedules one (a spare run is harmless, a missing one leaves a job unwatched).
 */
export function hasWatchdogDue(sql: Pick<SqlStorage, 'exec'>, nowMs: number): boolean {
	try {
		const row = sql.exec(`SELECT COUNT(*) AS n FROM container_schedules WHERE callback = 'watchdog' AND time > ?`, Math.floor(nowMs / 1000)).toArray()[0] as { n?: number } | undefined;
		return Number(row?.n) > 0;
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// Container self-test (GET /priv/_selftest, the release smoke): one real container start
// ---------------------------------------------------------------------------

export interface SelfTestResult {
	ok: boolean;
	/** start() → the container answered /status */
	startMs: number;
	at: string;
	/** Plain category only (startFailureReason); the raw error goes to the log, never the answer */
	error?: string;
	/** The answer is a stored earlier run */
	cached?: boolean;
	/** Not tested: every instance is busy (capacity full), which is not a broken image */
	skipped?: string;
	/** Worker version (CF_VERSION_METADATA) the run belongs to */
	version?: string;
	/** Real starts made for this version so far */
	runs?: number;
	/** UTC day (YYYY-MM-DD) and real starts made that day, across every version */
	day?: string;
	dayRuns?: number;
}

/** Never more than one real start per this interval, for any version (the route is public). */
export const SELFTEST_MIN_GAP_MS = 60 * 1000;
/** At most this many real starts per deployed Worker version, whatever callers ask. */
export const SELFTEST_MAX_RUNS = 10;
/** At most this many real starts per UTC day across all versions, so alternating versions cannot reset the cap. */
export const SELFTEST_MAX_DAY_RUNS = 30;
/** The release smoke fails a cold start slower than this. */
export const SELFTEST_START_LIMIT_MS = 60 * 1000;

/**
 * Start a container now, or answer with the stored run? The first call after a deploy (a new
 * version) runs; a pass is then reused for that version; a failure may rerun up to
 * SELFTEST_MAX_RUNS per version. Every real start, whatever the version, is at least
 * SELFTEST_MIN_GAP_MS after the last one and within SELFTEST_MAX_DAY_RUNS a day, which bounds what
 * anyone calling the public route can cost.
 */
export function selfTestDue(last: SelfTestResult | undefined, now: number, version: string | undefined): boolean {
	if (!last) return true;
	if (!(now - Date.parse(last.at) >= SELFTEST_MIN_GAP_MS)) return false;
	if (last.day === utcDay(now) && (last.dayRuns ?? 1) >= SELFTEST_MAX_DAY_RUNS) return false;
	if (last.version !== version) return true;
	if (last.ok) return false;
	return (last.runs ?? 1) < SELFTEST_MAX_RUNS;
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Counters for the next real start of `version` at `now`. */
export function selfTestRuns(last: SelfTestResult | undefined, version: string | undefined, now: number): Pick<SelfTestResult, 'runs' | 'day' | 'dayRuns'> {
	const day = utcDay(now);
	return {
		runs: last && last.version === version ? (last.runs ?? 1) + 1 : 1,
		day,
		dayRuns: last && last.day === day ? (last.dayRuns ?? 1) + 1 : 1,
	};
}

/**
 * A job's unfinished encode in MEDIA_PRIVATE (container/windowed-encode.mjs), kept from one attempt to
 * the next. Never under `pub/` or `priv/`, the only keys the edge serves; deleted when the job ends, and
 * by the bucket's 7-day rule (scripts/release/ensure-resources.ts) if that did not happen.
 */
export const workPrefix = (job: Pick<JobState, 'videoId' | 'jobId'>): string => `transcode-work/${job.videoId}/${job.jobId}/`;

/** The files of windowed-encode.mjs under the job's workPrefix, and nothing else. */
export function workKey(prefix: string, name: string): string | null {
	return /^(?:(?:source|audio|one-pass|w\d{1,4})\.json|(?:audio|w\d{1,4}-\d{2,4}p(?:-[a-z0-9]{6,16})?)\.mp4)$/.test(name) ? `${prefix}${name}` : null;
}

/** Keys an outbound PUT may write for this job (and nothing else). */
export function keyAllowed(prefix: string, key: string): boolean {
	if (!key.startsWith(`${prefix}/`)) return false;
	const rest = key.slice(prefix.length + 1);
	return /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)?$/.test(rest) && !rest.split('/').some((p) => p === '.' || p === '..');
}

/**
 * One rendition object, whole or (a single `bytes=` range) in part: 206 with Content-Range. A range
 * R2 cannot read (past the end) is 416.
 */
export async function renditionObject(bucket: R2Bucket, key: string, range: string | null): Promise<Response> {
	if (!range) {
		const obj = await bucket.get(key);
		if (!obj) return new Response('missing', { status: 404 });
		return new Response(obj.body, { headers: { 'content-length': String(obj.size) } });
	}
	const m = /^bytes=(\d+)-(\d+)$/.exec(range.trim());
	if (!m || Number(m[2]) < Number(m[1])) return new Response('range', { status: 416 });
	const offset = Number(m[1]);
	const head = await bucket.head(key);
	if (!head) return new Response('missing', { status: 404 });
	if (offset >= head.size) return new Response('range', { status: 416, headers: { 'content-range': `bytes */${head.size}` } });
	const length = Math.min(Number(m[2]), head.size - 1) - offset + 1;
	const obj = await bucket.get(key, { range: { offset, length } });
	if (!obj) return new Response('missing', { status: 404 });
	return new Response(obj.body, {
		status: 206,
		headers: { 'content-length': String(length), 'content-range': `bytes ${offset}-${offset + length - 1}/${head.size}` },
	});
}

/** Progress reports to api-videos: at most one per this interval, except when a rung changes state. */
export const PROGRESS_REPORT_MS = 10_000;

/** The rung states without their % ("360p:done,720p:uploading"): a change in it is a state change. */
export function rungStatesKey(rungs: R2RungProgress[] | undefined): string {
	return (rungs ?? []).map((r) => `${r.name}:${r.state}`).join(',');
}

/** Should this progress event go to api-videos now? `last` is the previous report (time and rung states). */
export function progressReportDue(last: { at: number; states: string } | undefined, rungs: R2RungProgress[] | undefined, now: number): boolean {
	if (!last) return true;
	if (rungStatesKey(rungs) !== last.states) return true;
	return now - last.at >= PROGRESS_REPORT_MS;
}

/**
 * How far the windows are, from a container event: `saved` is how many the next attempt would find. Once the
 * attempt gave them up for one pass (`onePass`) there are none: a stop is then one without progress, and the
 * one pass gets the time an attempt has (attemptLimitMs), as it would have had without the windows before it.
 */
export function notePassState(job: JobState, ev: { saved?: unknown; onePass?: unknown }, now: number): void {
	if (ev.onePass === true) job.onePassAt ??= now;
	if (job.onePassAt) job.savedWindows = 0;
	else if (Number.isSafeInteger(ev.saved) && (ev.saved as number) > 0) job.savedWindows = ev.saved as number;
}

/**
 * A container progress event: updates the job (progress, rung states) and says
 * what to report to api-videos now, if anything, and the new `last` to keep.
 */
export function onProgressEvent(
	job: JobState,
	ev: { progress: number; rungs?: unknown; saved?: unknown; onePass?: unknown },
	last: { at: number; states: string } | undefined,
	now: number,
): { report: { type: 'progress'; progress: number; rungs?: R2RungProgress[] } | null; last?: { at: number; states: string } } {
	const rungs = sanitizeRungs(ev.rungs);
	if (typeof ev.progress === 'number' && Number.isFinite(ev.progress)) job.progress = ev.progress;
	if (rungs) job.rungs = rungs;
	notePassState(job, ev, now);
	if (!progressReportDue(last, job.rungs, now)) return { report: null };
	return {
		report: { type: 'progress', progress: job.progress, ...(job.rungs ? { rungs: job.rungs } : {}) },
		last: { at: now, states: rungStatesKey(job.rungs) },
	};
}

/** Remux-only jobs (the public MP4 backfill) give up after this many failed deliveries. */
export const MP4_MAX_ATTEMPTS = 3;

/**
 * A job that found no container has not been tried: it comes back on every delivery the queue has
 * (START_RETRY_DELAYS), and is given up, and so reported, only on the last. Null: not that failure.
 */
export function capacityQueueAction(result: QueueOutcome, attempts: number): { ack: true; giveUp: boolean } | { ack: false; delaySeconds: number } | null {
	if (result.outcome !== 'failed' || result.fatal || !foundNoContainer(result.error)) return null;
	const next = startRetry(attempts);
	return next.giveUp ? { ack: true, giveUp: true } : { ack: false, delaySeconds: next.delaySeconds };
}

/** What a queued container job answered, as far as the queue policy looks. */
export interface QueueOutcome {
	outcome: 'ready' | 'busy' | 'failed';
	error?: string;
	fatal?: boolean;
}

/**
 * What the queue consumer does with a remux-only job's outcome: ack it, or retry later (busy: a
 * transcode of the video runs; failed: a transient error). `giveUp`: the last failure, reported.
 */
export function mp4QueueAction(
	result: QueueOutcome,
	attempts: number,
): { ack: true; giveUp: boolean } | { ack: false; delaySeconds: number } {
	const waits = capacityQueueAction(result, attempts);
	if (waits) return waits;
	if (result.outcome === 'ready') return { ack: true, giveUp: false };
	if (result.outcome === 'busy') return { ack: false, delaySeconds: 600 };
	if (result.fatal || attempts >= MP4_MAX_ATTEMPTS) return { ack: true, giveUp: true };
	return { ack: false, delaySeconds: Math.min(900, 120 * 2 ** Math.max(0, attempts - 1)) };
}

// ---------------------------------------------------------------------------
// Live recording review (VR9): review frames and audio from a live stream's HLS VOD
// ---------------------------------------------------------------------------

/** The recording's directory (the `vod.internal` handler serves only under it) and its playlist file. */
export function liveVodSource(vodUrl: string, brand: Brand): { base: string; file: string } | null {
	let url: URL;
	try {
		url = new URL(vodUrl);
	} catch {
		return null;
	}
	if (url.protocol !== 'https:' || url.username || url.password || url.port || (!brandHostSet(brand, 'live').has(url.hostname) && !isBunnyMediaHost(url.hostname))) return null;
	// Raw path (Bunny's token path keeps its %2F encoding): base = up to and including the last "/"
	const raw = url.pathname;
	const cut = raw.lastIndexOf('/');
	const file = raw.slice(cut + 1);
	if (!/^[A-Za-z0-9._-]+\.m3u8$/.test(file)) return null;
	return { base: `${url.origin}${raw.slice(0, cut + 1)}`, file };
}

/**
 * GET http://vod.internal/<rel> → `${base}<rel>`: only a relative path under the recording's
 * directory (no `..`, no scheme, no host), so the container can read that recording and nothing else.
 */
export function liveVodTarget(base: string, rel: string): string | null {
	const path = rel.split('?')[0]!;
	if (rel.length > 2048 || rel.includes('#') || /\p{Cc}/u.test(rel)
		|| path.split('/').some((segment) => !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(segment))) return null;
	return `${base}${rel}`;
}

export async function fetchLiveVod(request: Request, base: string): Promise<Response> {
	if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('method', { status: 405 });
	const url = new URL(request.url);
	const target = liveVodTarget(base, url.pathname.slice(1) + url.search);
	if (!target) return new Response('outside the recording', { status: 403 });
	const headers = new Headers();
	const range = request.headers.get('range');
	if (range) headers.set('range', range);
	const upstream = await fetch(target, { method: request.method, headers, redirect: 'manual' });
	if (upstream.status >= 300 && upstream.status < 400) {
		await upstream.body?.cancel();
		return new Response('recording redirect refused', { status: 502 });
	}
	const responseHeaders = new Headers({ 'content-type': upstream.headers.get('content-type') ?? 'application/octet-stream' });
	for (const name of ['content-length', 'content-range']) {
		const value = upstream.headers.get(name);
		if (value !== null) responseHeaders.set(name, value);
	}
	return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}

/** Same queue policy as a remux-only job: busy waits, a passing failure retries, then give up. */
export const liveReviewQueueAction = (result: QueueOutcome, attempts: number) => mp4QueueAction(result, attempts);

/** The review media prefix of a live recording job. */
export const liveReviewPrefix = (streamId: string, rev: string) => reviewMediaPrefix(streamId, rev);

/**
 * The startup times of an attempt (TranscodeStartup): `t0` when the Transcoder began it, `ready` when the
 * container answered on its port, `accepted` when it took the job. A retry has no dispatch time (it
 * waited on purpose). Pure.
 */
export function startupTimes(job: Pick<JobState, 'queuedAt' | 'attempt'>, cold: boolean, t0: number, ready: number, accepted: number, firstAttempt: boolean): TranscodeStartup {
	const queued = Date.parse(job.queuedAt);
	return {
		cold,
		readyMs: Math.max(0, ready - t0),
		acceptMs: Math.max(0, accepted - t0),
		...(firstAttempt && Number.isFinite(queued) ? { dispatchMs: Math.max(0, t0 - queued) } : {}),
	};
}
