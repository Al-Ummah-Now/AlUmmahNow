import {
	studioExportFileKey, studioExportLogoKey, studioExportSpecKey, studioExportSpecSchema,
	studioTitleDirection, studioTitleLines, studioTitleSide, studioOriginalKey, studioSourceKey, type StudioRenderJob, type StudioSourceChoice,
	tenantMap,
	womenHold,
} from '@al-ummah/shared-types';
/**
 * One FFmpeg container per video (Durable Object named by the video id), so a
 * redelivered or retried queue message reaches the instance that already has
 * the job. The container has no internet: it reads the source, writes R2 and
 * reports progress only through the outbound handlers below, each bound at job
 * start to this job's video, prefix and id.
 */
import { Container, type OutboundHandlerContext } from '@cloudflare/containers';
import { audioTrackFileKey, failRungs, MEDIA_MP4, mediaPrefix, sanitizeDetectedStreams, sanitizeFailure, sanitizeMp4, sanitizeSourceFacts, type AudioPackageJobMessage, type AudioProbeJobMessage, type AudioProfileJobMessage, type AudioTrackJobMessage, type CaptionAudioJobMessage, type LiveReviewJobMessage, type Mp4JobMessage, sanitizeRungs, type R2RungProgress, type TranscodeFailure, type TranscodeJobEvent, type TranscodeJobMessage, type TranscodeResult, type TranscodeSourceFacts, type WomenJobMessage } from '@al-ummah/shared-types';
import { parseRange } from './originals';
import { handleSourceRequest } from './source-handler';
import { THUMBNAIL_CHOICE_COUNT, THUMBNAIL_CHOICE_FILE, thumbnailChoicesBackfillRev, type ThumbnailChoicesJob } from '@al-ummah/shared-types';
import type { TranscodeStartFailure, TranscoderJobView } from '@al-ummah/shared-types';
import { brandOfEnv, DEFAULT_TENANT_ID } from '@al-ummah/tenancy';
import { objectRunsForTenant, runWithTenant, tenantEnv, tenantIdOf, tenantObjectEnv } from '@al-ummah/tenancy/worker';
import { bucketFor, errorText, log, type Env } from './env';
import { startupTimes, describeContainerStop, cancelledJob, containerSeconds, hasWatchdogDue, jobView, startFailureNote, isInfraFailure, keyAllowed, lastAttempt, selfTestDue, selfTestRuns, startFailureReason, type SelfTestResult, liveReviewPrefix, liveVodSource, fetchLiveVod, newJob, notePassState, onFailure, onMessage, onProgressEvent, probedSourceSeconds, savedMore, stagedKey, watchdogVerdict, resumeNote, WATCHDOG_SECONDS, type JobState, renditionObject, workKey, workPrefix } from './jobs';
import { askWomenWanted, askWomenWork, reportAudioPackage, reportAudioProbe, reportAudioProfile, reportAudioTrack, reportCaptionAudio, reportEvent, reportLiveReviewMedia, reportMp4Event, reportWomen } from './videos-api';
import { answerUpload } from './uploads';
import { abortOpenUploads, answerMultipart, isMultipartRequest, type MultipartTracker, type OpenUpload } from './multipart';
import { stagedResponse } from './staging';
import { packageKeyAllowed, serveAudioUpload } from './audio';
import { LEASE_MS, readTranscodeLimit, slotsOf } from './slot-state';
import { STUDIO_CAPACITY_WAIT_MS, studioClipSource, studioRenderDecision, type StudioRenderOutcome } from './studio-render';
import { audioProfileRequest, reviewAudioKeys, serveProfileChunk } from './audio-profile';
import { CAPTION_AUDIO_DELIVERY_MS, extractCaptionWindows, type CaptionAudioOutcome } from './caption-audio';
import { isContainerCapacityError, startContainerWithRetry, type StartContainerRetryOptions } from './container-start';
import { ContainerTurn } from './container-turn';
import { budgetOf, reserveBlurSpend } from './blur-budget';
import { WomenRun } from './women-run';
import { helperObject, SplitHelper, SplitRun, type HelperOrder, type SplitAnswer, type SplitCaller } from './split-run';
import { MAIN } from './split';

/** Source URL that answered, per video (isolate memory; a miss just re-probes). */
const chosenSource = tenantMap<string, string>();

type ContainerEvent =
	| { type: 'started'; jobId: string; source?: { durationSeconds?: unknown } }
	| { type: 'progress'; jobId: string; progress: number; rungs?: R2RungProgress[]; saved?: number; onePass?: boolean }
	| { type: 'ready'; jobId: string; result: TranscodeResult }
	| { type: 'failed'; jobId: string; error: string; fatal?: boolean; failure?: Partial<TranscodeFailure>; rungs?: R2RungProgress[]; saved?: number; onePass?: boolean; sourceFacts?: unknown };

/** What finishFailed adds to the container's own report (attempt, timing, instance). */
type FailureParts = Partial<TranscodeFailure>;

/** What a remux-only job did (the queue consumer acks, retries or gives up on it). */
export type Mp4Outcome = { outcome: 'ready' | 'busy' } | { outcome: 'failed'; error: string; fatal: boolean };
/** A caption audio delivery: as Mp4Outcome, or `more` (time is up; send the job on from `fromChunk`). */
/** What a thumbnail choices job did inside the DO (structured so retryable start failures do not throw uncaught jsrpc errors). */
export type ThumbnailChoicesOutcome = { outcome: 'ready'; files: string[] } | { outcome: 'busy' } | { outcome: 'failed'; error: string };
/** Queue entry result of startJob: structured failure avoids uncaught jsrpc errors when container capacity is full. */
export type StartJobOutcome = 'started' | 'duplicate' | 'superseded' | 'relaunched' | { outcome: 'failed'; error: string };

/** Delete every object under a prefix (a failed attempt's leftovers). */
export async function deletePrefix(bucket: R2Bucket, prefix: string): Promise<number> {
	let deleted = 0;
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix, cursor, limit: 1000 });
		if (page.objects.length) {
			await bucket.delete(page.objects.map((o) => o.key));
			deleted += page.objects.length;
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return deleted;
}

/**
 * The job's open multipart uploads live in its Durable Object (by video id), so an upload a dead
 * container never completed or aborted is aborted when the attempt ends. No video id: not recorded
 * (R2 still drops it after 7 days).
 */
function multipartTracker(env: Env, videoId: string | undefined): MultipartTracker | undefined {
	if (!videoId) return undefined;
	const stub = () => env.TRANSCODER.get(env.TRANSCODER.idFromName(videoId));
	return {
		opened: (key, uploadId) => stub().multipartOpened(key, uploadId),
		closed: (key, uploadId) => stub().multipartClosed(key, uploadId),
	};
}

/**
 * The container class takes a new exit promise (`monitor`) for every start it tries, and looks at it only
 * at the next try, a second later. Without an instance to give, the runtime rejects it at once: an
 * unhandled error of the alarm or call that was starting it, once per try, although the class reads the
 * same rejection afterwards. Each promise gets a handler as it is set; what the class sees is unchanged.
 */
function handleMonitorRejections(container: object): void {
	let monitor = (container as { monitor?: Promise<unknown> }).monitor;
	Object.defineProperty(container, 'monitor', {
		configurable: true,
		enumerable: true,
		get: () => monitor,
		set: (next?: Promise<unknown>) => {
			monitor = next;
			next?.catch(() => undefined);
		},
	});
}

/** Open uploads kept per video, newest last; more than this means something is wrong, oldest go first. */
const MAX_OPEN_UPLOADS = 64;

export class Transcoder extends Container<Env> {
	override defaultPort = 8080;
	// The watchdog's /status call every minute keeps a working container awake
	override sleepAfter = '5m';
	override enableInternet = false;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx as never, tenantObjectEnv(ctx, env));
		handleMonitorRejections(this);
	}

	/** The handlers below run with the plain env, outside this object: a brand's job carries its tenant in their params. */
	override setOutboundByHosts<Params = unknown>(hosts: Record<string, string | { method: string; params?: Params }>): Promise<void> {
		const tenant = tenantIdOf(this.env);
		if (tenant === DEFAULT_TENANT_ID) return super.setOutboundByHosts(hosts as never);
		return super.setOutboundByHosts(Object.fromEntries(
			Object.entries(hosts).map(([host, to]) => [host, typeof to === 'string' ? { method: to, params: { tenant } } : { ...to, params: { ...to.params, tenant } }]),
		) as never);
	}

	// Registered after the class (see the end of this file): a static class field would shadow
	// Container's static setter (ES2022 define semantics) and the handlers would never register.
	static readonly handlers = {
		/**
		 * GET http://source.internal/src (Range passed through) → the first source that
		 * answers: Bunny's original, else its highest MP4 fallback (remembered per job).
		 */
		async source(req: Request, env: Env, ctx: OutboundHandlerContext<{ videoId: string; edit?: StudioSourceChoice }>): Promise<Response> {
			const { videoId, edit } = ctx.params;
			if (!edit) return handleSourceRequest(req, env, videoId, { chosenSource });
			if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('method', { status: 405 });
			const key = studioSourceKey(videoId, edit);
			const object = await env.MEDIA_PRIVATE.head(key);
			if (!object) return new Response('source_missing', { status: 404 });
			const rangeHeader = req.headers.get('range');
			const range = parseRange(rangeHeader, object.size);
			if (!range) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${object.size}` } });
			const length = range.end - range.start + 1;
			const headers = new Headers({ 'content-type': 'application/octet-stream', 'content-length': String(length), 'x-media-source': 'studio' });
			if (rangeHeader) headers.set('content-range', `bytes ${range.start}-${range.end}/${object.size}`);
			const status = rangeHeader ? 206 : 200;
			if (req.method === 'HEAD') return new Response(null, { status, headers });
			const content = await env.MEDIA_PRIVATE.get(key, { range: { offset: range.start, length } });
			return content ? new Response(content.body, { status, headers }) : new Response('source_missing', { status: 404 });
		},

		/** Private output and logo for exactly one Studio revision. */
		async studio(req: Request, env: Env, ctx: OutboundHandlerContext<{ input: string; output: string; original: string; sources: ({ videoId: string; choice?: StudioSourceChoice } | null)[] }>): Promise<Response> {
			const path = new URL(req.url).pathname;
			if (req.method === 'GET' && path === '/logo') {
				const logo = await env.MEDIA_PRIVATE.get(ctx.params.input);
				return logo ? new Response(logo.body, { headers: { 'content-length': String(logo.size) } }) : new Response('missing', { status: 404 });
			}
			if (req.method === 'GET' && path.startsWith('/sources/')) {
				return studioClipSource(path, ctx.params.sources, (input) =>
					Transcoder.handlers.source(req, env, { ...ctx, params: { videoId: input.videoId, edit: input.choice } }));
			}
			if (req.method === 'PUT' && path === '/original') {
				if (await env.MEDIA_PRIVATE.head(ctx.params.original)) {
					await req.body?.cancel();
					return new Response(null, { status: 200 });
				}
				return answerUpload(env.MEDIA_PRIVATE, ctx.params.original, req);
			}

			if (req.method === 'PUT' && path === '/video.mp4') return answerUpload(env.MEDIA_PRIVATE, ctx.params.output, req);
			return new Response('outside the export', { status: 403 });
		},

		/**
		 * PUT http://media.internal/<key> → R2, only under this job's prefix. A file above one PUT goes in
		 * parts (?uploads, ?uploadId=…&partNumber=n, ?uploadId=…: multipart.ts), each recorded with the job.
		 */
		async media(req: Request, env: Env, ctx: OutboundHandlerContext<{ prefix: string; videoId?: string; tracks?: boolean }>): Promise<Response> {
			const url = new URL(req.url);
			const key = decodeURIComponent(url.pathname.slice(1));
			if (!keyAllowed(ctx.params.prefix, key) && !(ctx.params.tracks && packageKeyAllowed(ctx.params.prefix, key))) return new Response('key outside the job', { status: 403 });
			if (isMultipartRequest(url)) return answerMultipart(bucketFor(env, key), key, req, multipartTracker(env, ctx.params.videoId));
			if (req.method !== 'PUT') return new Response('method', { status: 405 });
			return answerUpload(bucketFor(env, key), key, req);
		},
		/** GET|PUT http://work.internal/<name> → this job's unfinished encode, for its next attempt (jobs.ts workPrefix) */
		async work(req: Request, env: Env, ctx: OutboundHandlerContext<{ prefix: string }>): Promise<Response> {
			const key = workKey(ctx.params.prefix, decodeURIComponent(new URL(req.url).pathname.slice(1)));
			if (!key) return new Response('key outside the job', { status: 403 });
			if (req.method === 'GET') {
				const object = await env.MEDIA_PRIVATE.get(key);
				return object ? new Response(object.body, { headers: { 'content-length': String(object.size) } }) : new Response('missing', { status: 404 });
			}
			if (req.method !== 'PUT') return new Response('method', { status: 405 });
			return answerUpload(env.MEDIA_PRIVATE, key, req);
		},
		/** POST http://split.internal/<op> → the windows of a long encode, in its job's object (split-run.ts); `left`: a helper is done */
		async split(req: Request, env: Env, ctx: OutboundHandlerContext<SplitCaller>): Promise<Response> {
			if (req.method !== 'POST') return new Response('method', { status: 405 });
			const { videoId, jobId, by, token } = ctx.params;
			const op = new URL(req.url).pathname.slice(1);
			const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
			if (!body) return new Response('bad request', { status: 400 });
			if (op === 'left' && by !== MAIN) {
				await env.TRANSCODER.get(helperObject(env, videoId, by)).helpDone(token, typeof body.error === 'string' ? body.error : undefined);
				return Response.json({});
			}
			const answer = await env.TRANSCODER.get(env.TRANSCODER.idFromName(videoId)).splitAsk({ videoId, jobId, by, token }, op, body);
			return new Response(answer.body, { status: answer.status, headers: { 'content-type': 'application/json' } });
		},
		/** PUT http://review.internal/<key> → MEDIA_PRIVATE, only under this job's review/<videoId>/<rev>/ prefix */
		async review(req: Request, env: Env, ctx: OutboundHandlerContext<{ prefix: string }>): Promise<Response> {
			const key = decodeURIComponent(new URL(req.url).pathname.slice(1));
			if (req.method !== 'PUT') return new Response('method', { status: 405 });
			if (!ctx.params.prefix || !key.startsWith(ctx.params.prefix) || key.includes('..')) return new Response('key outside the job', { status: 403 });
			return answerUpload(env.MEDIA_PRIVATE, key, req);
		},
		/**
		 * GET http://rendition.internal/<rel> → an object of this job's rendition (read only): the ready one of a remux, or what a
		 * transcode has uploaded so far.
		 * A Range header reads only that part (a segment of a single-file rendition) and answers 206.
		 */
		async rendition(req: Request, env: Env, ctx: OutboundHandlerContext<{ prefix: string; tracks?: boolean }>): Promise<Response> {
			if (req.method !== 'GET') return new Response('method', { status: 405 });
			const key = `${ctx.params.prefix}/${decodeURIComponent(new URL(req.url).pathname.slice(1))}`;
			if (!keyAllowed(ctx.params.prefix, key) && !(ctx.params.tracks && packageKeyAllowed(ctx.params.prefix, key))) return new Response('key outside the job', { status: 403 });
			return renditionObject(bucketFor(env, key), key, req.headers.get('range'));
		},
		/** GET http://places.internal/ → where the women are in this job's video (read only) */
		async places(req: Request, env: Env, ctx: OutboundHandlerContext<{ key: string }>): Promise<Response> {
			if (req.method !== 'GET') return new Response('method', { status: 405 });
			return renditionObject(bucketFor(env, ctx.params.key), ctx.params.key, null);
		},
		/** GET http://staging.internal/<rendition>/<file> → the creator's pre-encoded rendition files (D11; read only, this job's staging prefix) */
		async staging(req: Request, env: Env, ctx: OutboundHandlerContext<{ prefix: string; rungs: string }>): Promise<Response> {
			if (req.method !== 'GET') return new Response('method', { status: 405 });
			const key = stagedKey({ prefix: ctx.params.prefix, rungs: ctx.params.rungs.split(',') }, decodeURIComponent(new URL(req.url).pathname.slice(1)));
			if (!key) return new Response('key outside the job', { status: 403 });
			// A single-file rendition's stream.mp4 above one PUT was staged in parts: served joined
			return stagedResponse(env.MEDIA_PRIVATE, ctx.params.prefix, key);
		},
		/** The legacy job only writes its own private candidate JPEGs. */
		async choices(req: Request, env: Env, ctx: OutboundHandlerContext<{ prefix: string }>): Promise<Response> {
			const key = decodeURIComponent(new URL(req.url).pathname.slice(1));
			if (req.method !== 'PUT') return new Response('method', { status: 405 });
			if (!keyAllowed(ctx.params.prefix, key) || !THUMBNAIL_CHOICE_FILE.test(key.slice(ctx.params.prefix.length + 1))) {
				return new Response('key outside the job', { status: 403 });
			}
			return answerUpload(env.MEDIA_PRIVATE, key, req);
		},
		/** PUT http://mp4.internal/<prefix>/video.mp4 → R2: the one object a remux-only job may write */
		async mp4(req: Request, env: Env, ctx: OutboundHandlerContext<{ prefix: string; videoId?: string }>): Promise<Response> {
			const url = new URL(req.url);
			const key = decodeURIComponent(url.pathname.slice(1));
			if (key !== `${ctx.params.prefix}/${MEDIA_MP4}`) return new Response('key outside the job', { status: 403 });
			if (isMultipartRequest(url)) return answerMultipart(bucketFor(env, key), key, req, multipartTracker(env, ctx.params.videoId));
			if (req.method !== 'PUT') return new Response('method', { status: 405 });
			return answerUpload(bucketFor(env, key), key, req);
		},
		/**
		 * GET http://vod.internal/<rel> → a live recording's playlist or segment, read only and only
		 * under that recording's directory (live review jobs; the container has no internet)
		 */
		async vod(req: Request, _env: Env, ctx: OutboundHandlerContext<{ base: string }>): Promise<Response> {
			return fetchLiveVod(req, ctx.params.base);
		},
		/** GET http://audioin.internal/src (Range) → an uploaded audio track's file, its chunks concatenated (audio-track jobs) */
		async audioin(req: Request, env: Env, ctx: OutboundHandlerContext<{ videoId: string; trackId: string; uploadId: string; bytes: number }>): Promise<Response> {
			if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('method', { status: 405 });
			if (new URL(req.url).pathname !== '/src') return new Response('not the upload', { status: 403 });
			return serveAudioUpload(env, ctx.params, req.headers.get('range'));
		},
		/** PUT http://audioout.internal/audio/<videoId>/<trackId>/track.m4a → MEDIA_ORIGINALS: the one object an audio-track job writes */
		async audioout(req: Request, env: Env, ctx: OutboundHandlerContext<{ key: string }>): Promise<Response> {
			const key = decodeURIComponent(new URL(req.url).pathname.slice(1));
			if (req.method !== 'PUT') return new Response('method', { status: 405 });
			if (key !== ctx.params.key || !env.MEDIA_ORIGINALS) return new Response('key outside the job', { status: 403 });
			return answerUpload(env.MEDIA_ORIGINALS, key, req);
		},
		/** GET http://trackin.internal/<trackId> → that track's normalised file, only the package's tracks (read only) */
		async trackin(req: Request, env: Env, ctx: OutboundHandlerContext<{ videoId: string; trackIds: string[] }>): Promise<Response> {
			if (req.method !== 'GET') return new Response('method', { status: 405 });
			const trackId = decodeURIComponent(new URL(req.url).pathname.slice(1));
			if (!ctx.params.trackIds.includes(trackId) || !env.MEDIA_ORIGINALS) return new Response('not a track of the job', { status: 403 });
			const obj = await env.MEDIA_ORIGINALS.get(audioTrackFileKey(ctx.params.videoId, trackId));
			if (!obj) return new Response('missing', { status: 404 });
			return new Response(obj.body, { headers: { 'content-length': String(obj.size), 'content-type': 'audio/mp4' } });
		},
		/** GET|PUT http://pkg.internal/<key> → the package under <prefix>/a/ and its master_a<n>.m3u8 (GET only tells whether an object exists) */
		async pkg(req: Request, env: Env, ctx: OutboundHandlerContext<{ prefix: string }>): Promise<Response> {
			const key = decodeURIComponent(new URL(req.url).pathname.slice(1));
			if (!packageKeyAllowed(ctx.params.prefix, key)) return new Response('key outside the job', { status: 403 });
			if (req.method === 'GET') {
				const head = await bucketFor(env, key).head(key);
				return head ? new Response('1', { status: 200 }) : new Response('missing', { status: 404 });
			}
			if (req.method !== 'PUT') return new Response('method', { status: 405 });
			return answerUpload(bucketFor(env, key), key, req);
		},
		/** GET http://profilein.internal/<n> → the n-th review audio chunk of an audio profile job (read only) */
		async profilein(req: Request, env: Env, ctx: OutboundHandlerContext<{ keys: string[] }>): Promise<Response> {
			return serveProfileChunk(req, env.MEDIA_PRIVATE, ctx.params.keys);
		},
		/** POST http://control.internal/event → this job's Durable Object */
		async control(req: Request, env: Env, ctx: OutboundHandlerContext<{ videoId: string; jobId: string }>): Promise<Response> {
			if (req.method !== 'POST') return new Response('method', { status: 405 });
			const body = (await req.json()) as ContainerEvent;
			if (body.jobId !== ctx.params.jobId) return new Response('wrong job', { status: 409 });
			await env.TRANSCODER.get(env.TRANSCODER.idFromName(ctx.params.videoId)).onContainerEvent(body);
			return new Response(null, { status: 204 });
		},
	};

	/** media.internal / mp4.internal: the container opened a multipart upload (multipart.ts). */
	async multipartOpened(key: string, uploadId: string): Promise<void> {
		const open = (await this.ctx.storage.get<OpenUpload[]>('multipart')) ?? [];
		open.push({ key, uploadId, at: Date.now() });
		await this.ctx.storage.put('multipart', open.slice(-MAX_OPEN_UPLOADS));
	}

	/** The container completed or aborted it. */
	async multipartClosed(key: string, uploadId: string): Promise<void> {
		const open = (await this.ctx.storage.get<OpenUpload[]>('multipart')) ?? [];
		const left = open.filter((u) => !(u.key === key && u.uploadId === uploadId));
		if (left.length === open.length) return;
		if (left.length) await this.ctx.storage.put('multipart', left);
		else await this.ctx.storage.delete('multipart');
	}

	/** Abort what the attempt left open (no orphan parts), then forget them. */
	private async abortOpenUploads(videoId: string): Promise<void> {
		const open = await this.ctx.storage.get<OpenUpload[]>('multipart');
		if (!open?.length) return;
		const aborted = await abortOpenUploads((key) => bucketFor(this.env, key), open);
		await this.ctx.storage.delete('multipart');
		log.warn('[Transcoder] Aborted multipart uploads the attempt left open', { videoId, open: open.length, aborted });
	}

	private async job(): Promise<JobState | undefined> {
		return this.ctx.storage.get<JobState>('job');
	}

	private async save(job: JobState): Promise<void> {
		await this.ctx.storage.put('job', job);
	}

	// -----------------------------------------------------------------------
	// A long encode on several containers (split-run.ts): this object as the job's, and as a helper's
	// -----------------------------------------------------------------------

	private readonly split = new SplitRun(this.ctx.storage, this.env, () => this.job());

	private readonly helper = new SplitHelper({
		id: this.ctx.id.toString(),
		storage: this.ctx.storage,
		env: this.env,
		running: () => !!this.ctx.container?.running,
		launch: async ({ videoId, jobId, by, token, key, spec, workPrefix: prefix, source }) => {
			await this.setOutboundByHosts<object>({
				'source.internal': { method: 'source', params: source },
				'work.internal': { method: 'work', params: { prefix } },
				'split.internal': { method: 'split', params: { videoId, jobId, by, token } satisfies SplitCaller },
			});
			await this.startContainer('help', { maxAttempts: 2 });
			const res = await this.containerFetch('http://container/windows', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jobId, key, spec: JSON.parse(spec) }) });
			if (res.status !== 202) throw new Error(`container refused the work: HTTP ${res.status} ${await res.text()}`);
		},
		status: async () => {
			const res = await this.containerFetch('http://container/status');
			return res.ok ? res.json() : null;
		},
		destroy: () => this.destroy(),
		later: (seconds, callback, token) => this.schedule(seconds, callback, token),
	});

	/** As `women:<videoId>`: the version of a video with only the women blurred (women-run.ts) */
	private readonly women = new WomenRun({
		storage: this.ctx.storage,
		now: () => Date.now(),
		work: (job) => askWomenWork(this.env, job),
		wanted: (job) => askWomenWanted(this.env, job),
		reserve: (tryId, seconds, videoId) => reserveBlurSpend(this.env, tryId, 'women', seconds, womenHold(videoId)),
		settle: async (tryId, seconds) => void (await budgetOf(this.env).settleBlur(tryId, seconds)),
		place: async ({ videoId, jobId }) => slotsOf(this.env).acquireSpare(this.ctx.id.toString(), videoId, jobId, await readTranscodeLimit(this.env)),
		// Not heard: it goes on, and says so again in a minute
		keepPlace: (jobId) => slotsOf(this.env).renewHelper(this.ctx.id.toString(), jobId).catch(() => true),
		leavePlace: (jobId) => slotsOf(this.env).releaseHelper(this.ctx.id.toString(), jobId).catch((error: unknown) => log.warn('[BlurWomen] Could not give a place back; it lapses', { jobId, error: errorText(error) })),
		launch: async ({ jobId, source, prefix, places, durationSeconds, tracks }) => {
			await this.setOutboundByHosts<object>({
				'rendition.internal': { method: 'rendition', params: { prefix: source, ...(tracks ? { tracks: true } : {}) } },
				'media.internal': { method: 'media', params: { prefix, ...(tracks ? { tracks: true } : {}) } },
				'places.internal': { method: 'places', params: { key: places } },
			});
			await this.startContainer('women', { maxAttempts: 2 });
			const res = await this.containerFetch('http://container/women', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jobId, prefix, durationSeconds, ...(tracks ? { tracks } : {}) }) });
			const said = await res.text();
			if (res.status !== 202) throw new Error(`container refused the work: HTTP ${res.status} ${said.slice(0, 200)}`);
		},
		ask: async () => {
			const res = await this.containerFetch('http://container/women');
			return res.ok ? res.json() : null;
		},
		running: () => !!this.ctx.container?.running,
		stop: () => this.destroy(),
		report: (report) => reportWomen(this.env, report),
		later: (seconds, token) => this.schedule(seconds, 'womenStep', token),
	});

	async makeWomen(job: WomenJobMessage): Promise<void> {
		await (job.stop ? this.women.drop(job.jobId) : this.women.take(job));
	}

	/** schedule() callback */
	async womenStep(token: string): Promise<void> {
		await this.women.step(token);
	}

	/** split.internal */
	async splitAsk(who: SplitCaller, op: string, body: Record<string, unknown>): Promise<SplitAnswer> {
		if (op === 'close' && who.by === MAIN) {
			const job = await this.job();
			if (job?.jobId === who.jobId && String(job.attemptStartedAt) === who.token) await this.split.end(who.videoId, 'the windows are done');
			return { status: 200, body: '{}' };
		}
		const answer = await this.split.ask(who, op, body);
		const job = op === 'open' && answer.status === 200 ? await this.job() : undefined;
		if (job) this.ctx.waitUntil(this.split.tend(job));
		return answer;
	}

	async helperLeft(by: string, token: string, failed: boolean): Promise<void> {
		await this.split.left(by, token, failed);
	}

	async help(order: HelperOrder): Promise<void> {
		await this.helper.help(order);
	}

	/** schedule() callbacks of a helper */
	async helpStart(token: string): Promise<void> {
		await this.helper.begin(token);
	}

	async helpWatch(token: string): Promise<void> {
		await this.helper.watch(token);
	}

	/** Its container has no window left to take, or broke (it asks this itself, so it is not kept waiting for its own end). */
	async helpDone(token: string, error?: string): Promise<void> {
		this.ctx.waitUntil(this.helper.end(error ? `failed: ${error.slice(0, 300)}` : 'no window left', !!error, token));
	}

	/** From the job's object, or TranscodeSlots when a job needs its place. */
	async stopHelping(reason: string, token?: string): Promise<void> {
		await Promise.all([this.helper.end(reason, false, token), this.women.giveWay()]);
	}

	/** Start the backing container with gentler polling and bounded backoff on transient capacity errors. */
	private async startContainer(operation: string, opts: Pick<StartContainerRetryOptions, 'maxAttempts'> = {}): Promise<void> {
		await startContainerWithRetry(
			(cancellationOptions) => this.startAndWaitForPorts({ cancellationOptions }),
			{
				...opts,
				onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
					log.warn('[Transcoder] Container capacity busy; retrying start', {
						operation,
						attempt,
						maxAttempts,
						delayMs,
						error: errorText(error).slice(0, 200),
					});
				},
			},
		);
	}

	/** Queue consumer entry. Idempotent per job id (a lost launch of the same job starts again). */
	async startJob(msg: TranscodeJobMessage): Promise<StartJobOutcome> {
		const current = await this.job();
		const action = onMessage(current, msg, Date.now());
		if (action === 'duplicate') {
			// The consumer took a slot for it: a job that is over gives it back at once
			if (current && current.status !== 'running' && current.status !== 'waiting_retry' && current.status !== 'stopping') await this.freeSlot(current);
			return 'duplicate';
		}
		if (action === 'relaunch') {
			log.warn('[Transcoder] Launch was lost (restarted mid-start); starting again', { videoId: msg.videoId, jobId: msg.jobId });
			await this.destroy().catch(() => undefined);
		}
		if (action === 'supersede' && current) {
			log.warn('[Transcoder] Newer job supersedes a running one', { videoId: msg.videoId, old: current.jobId, new: msg.jobId });
			await this.split.end(current.videoId, 'a newer job of the video began');
			await this.destroy().catch(() => undefined);
			await this.abortOpenUploads(current.videoId).catch(() => undefined);
			await deletePrefix(bucketFor(this.env, current.prefix), `${current.prefix}/`).catch(() => undefined);
			await this.dropWork(current);
			// The old job's staged renditions, unless the new job is handed the same ones
			if (current.prebuilt && current.prebuilt.stagingId !== msg.prebuilt?.stagingId) await this.dropStaging(current);
		}
		const job = newJob(msg, Date.now());
		await this.save(job);
		await this.ctx.storage.delete('progressReported');
		// Armed before the launch: if this object or its container restarts mid-start (a deploy),
		// the watchdog still finds the job and retries it (launch_lost) instead of it hanging
		await this.armWatchdog();
		try {
			await this.launch(job, true);
			// Started: the earlier failed starts no longer explain anything (the admin panel)
			await this.ctx.storage.delete('startFailure');
		} catch (error) {
			// Not started: forget it, so the queue's redelivery starts it again (not a "duplicate")
			await this.ctx.storage.delete('job');
			await this.destroy().catch(() => undefined);
			await this.freeSlot(job);
			return { outcome: 'failed', error: errorText(error).slice(0, 300) };
		}
		return action === 'supersede' ? 'superseded' : action === 'relaunch' ? 'relaunched' : 'started';
	}

	private async launch(job: JobState, firstAttempt = false): Promise<void> {
		// Startup timing (TranscodeStartup): was the container already up (warm reuse) or booted for this attempt
		const t0 = Date.now();
		const cold = !this.ctx.container?.running;
		const split = await this.split.wanted(job, lastAttempt(job));
		if (!split) await this.split.end(job.videoId, 'this attempt works alone');
		await this.setOutboundByHosts({
			'source.internal': { method: 'source', params: { videoId: job.videoId, ...(job.studioSource ? { edit: job.studioSource } : {}) } },
			'media.internal': { method: 'media', params: { prefix: job.prefix, videoId: job.videoId } },
			// A long video's output is not kept on the container's disk: its MP4 is made from what is uploaded
			'rendition.internal': { method: 'rendition', params: { prefix: job.prefix } },
			'control.internal': { method: 'control', params: { videoId: job.videoId, jobId: job.jobId } },
			'work.internal': { method: 'work', params: { prefix: workPrefix(job) } },
			...(split ? { 'split.internal': { method: 'split', params: { videoId: job.videoId, jobId: job.jobId, by: MAIN, token: String(job.attemptStartedAt) } satisfies SplitCaller } } : {}),
			...(job.reviewPrefix ? { 'review.internal': { method: 'review', params: { prefix: job.reviewPrefix } } } : {}),
			...(job.prebuilt ? { 'staging.internal': { method: 'staging', params: { prefix: job.prebuilt.prefix, rungs: job.prebuilt.rungs.join(',') } } } : {}),
		});
		await this.startContainer('transcode');
		const ready = Date.now();
		const res = await this.containerFetch('http://container/jobs', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ jobId: job.jobId, prefix: job.prefix, attempt: job.attempt, videoId: job.videoId, rev: job.rev, ...(lastAttempt(job) ? { onePass: true } : {}), ...(split ? { split: true } : {}), ...(job.sha256 ? { sha256: job.sha256 } : {}), ...(job.maxDurationSeconds ? { maxDurationSeconds: job.maxDurationSeconds } : {}), ...(job.review ? { review: job.review, reviewPrefix: job.reviewPrefix } : {}), ...(job.prebuilt ? { prebuilt: { rungs: job.prebuilt.rungs } } : {}) }),
		});
		if (res.status !== 202 && res.status !== 200) throw new Error(`container refused the job: HTTP ${res.status} ${await res.text()}`);
		job.launchedAt = Date.now();
		job.startup = startupTimes(job, cold, t0, ready, job.launchedAt, firstAttempt);
		delete job.capacityWaits;
		await this.save(job);
		await this.armWatchdog();
		await this.report(job, { type: 'started', startup: job.startup });
	}

	/** The unfinished encode a next attempt would go on from: there is none once the job ends. */
	private async dropWork(job: JobState): Promise<void> {
		await deletePrefix(this.env.MEDIA_PRIVATE, workPrefix(job)).catch((e) => log.warn('[Transcoder] Unfinished encode cleanup failed', { videoId: job.videoId, error: errorText(e) }));
	}

	/** The creator's staged renditions are done with once the job ends (used or not). */
	private async dropStaging(job: JobState): Promise<void> {
		if (!job.prebuilt) return;
		await deletePrefix(this.env.MEDIA_PRIVATE, job.prebuilt.prefix).catch((e) => log.warn('[Transcoder] Staging cleanup failed', { videoId: job.videoId, error: errorText(e) }));
	}

	/** From the container (control.internal). */
	async onContainerEvent(ev: ContainerEvent): Promise<void> {
		const job = await this.job();
		if (!job || job.jobId !== ev.jobId || job.status !== 'running') return;
		const now = Date.now();
		job.lastSeenAt = now;
		job.launchedAt ??= now;
		if (ev.type === 'progress') {
			// At most one report per 10 s, but every rung state change at once (the admin chips)
			const step = onProgressEvent(job, ev, await this.ctx.storage.get<{ at: number; states: string }>('progressReported'), now);
			await this.save(job);
			if (step.report) {
				await this.ctx.storage.put('progressReported', step.last);
				await this.report(job, step.report).catch(() => undefined);
			}
			return;
		}
		if (ev.type === 'started') {
			// The probed length sets how long this attempt (and later ones, same source) may run
			const seconds = probedSourceSeconds(ev.source);
			if (seconds !== undefined) job.sourceSeconds = seconds;
			// FFmpeg is running (after the source probe): the last startup time, sent once
			if (job.startup && job.startup.ffmpegMs === undefined) {
				job.startup = { ...job.startup, ffmpegMs: Math.max(0, now - job.attemptStartedAt) };
				await this.save(job);
				await this.report(job, { type: 'started', startup: job.startup }).catch(() => undefined);
				return;
			}
			return this.save(job);
		}
		if (ev.type === 'ready') return this.finishReady(job, ev.result);
		const rungs = sanitizeRungs(ev.rungs);
		if (rungs) job.rungs = rungs;
		notePassState(job, ev, now);
		return this.finishFailed(job, ev.error, !!ev.fatal, ev.failure ?? {}, sanitizeSourceFacts(ev.sourceFacts));
	}

	private async finishReady(job: JobState, result: TranscodeResult): Promise<void> {
		const now = Date.now();
		job.priorSeconds = containerSeconds(job, now);
		job.status = 'ready';
		job.progress = 1;
		job.result = result;
		job.rungs = result.rungs.map((r) => ({ name: r.name, state: 'done' }));
		job.finishedAt = now;
		await this.save(job);
		// Every file completed; an upload left open is a stray (a create whose answer was lost)
		await this.abortOpenUploads(job.videoId).catch((e) => log.warn('[Transcoder] Multipart cleanup failed', { videoId: job.videoId, error: errorText(e) }));
		await this.dropStaging(job);
		await this.split.end(job.videoId, 'the video is ready');
		await this.dropWork(job);
		await this.report(job, { type: 'ready', result });
		await this.freeSlot(job);
		await this.stop().catch(() => undefined);
	}

	private async finishFailed(job: JobState, error: string, fatal: boolean, parts: FailureParts = {}, facts: TranscodeSourceFacts | null = null): Promise<void> {
		const now = Date.now();
		const failure = sanitizeFailure({
			stage: 'start',
			...parts,
			error,
			attempt: job.attempt,
			elapsedMs: now - job.attemptStartedAt,
			at: new Date(now).toISOString(),
			instanceId: this.ctx.id.toString(),
		} as TranscodeFailure);
		job.failure = failure;
		log.warn('[Transcoder] Attempt failed', { videoId: job.videoId, jobId: job.jobId, ...failure, stderrTail: undefined });
		job.priorSeconds = containerSeconds(job, now);
		job.error = error;
		// Whatever was not finished failed with the attempt (the chips show the reason)
		job.rungs = failRungs(job.rungs);
		// Before destroy(): its onStop must see our own teardown, not a crash. Without this the
		// stop re-entered here as 'container_stopped' and replaced the real error (2026-11-12:
		// a 'no source yet' wait gave up after 3 quick attempts instead of waiting for Bunny).
		job.status = 'stopping';
		await this.save(job);
		await this.destroy().catch(() => undefined);
		// After destroy(): a container still running could open another upload in between, or complete one
		await this.abortOpenUploads(job.videoId).catch((e) => log.warn('[Transcoder] Multipart cleanup failed', { videoId: job.videoId, error: errorText(e) }));
		// Only what viewers would get: the encode saved for the next attempt stays (dropWork below, when there is none)
		await deletePrefix(bucketFor(this.env, job.prefix), `${job.prefix}/`).catch((e) => log.warn('[Transcoder] Cleanup failed', { videoId: job.videoId, error: errorText(e) }));
		if (job.reviewPrefix) await deletePrefix(this.env.MEDIA_PRIVATE, job.reviewPrefix).catch(() => undefined);
		const infra = isInfraFailure(error, parts.exitCode);
		const next = onFailure(job, error, fatal, infra);
		if (next.retry) {
			job.status = 'waiting_retry';
			job.retryKeepsAttempt = !!next.keepsAttempt;
			if (next.cause === 'capacity') job.capacityWaits = (job.capacityWaits ?? 0) + 1;
			else {
				job.infraRetries = next.cause === 'infra' ? (savedMore(job) ? 0 : (job.infraRetries ?? 0)) + 1 : 0;
				job.savedAtFailure = Math.max(job.savedAtFailure ?? 0, job.savedWindows ?? 0);
			}
			job.nextRetryAt = now + next.delaySeconds * 1000;
			await this.save(job);
			await this.report(job, { type: 'failed', error, final: false, failure, ...(facts ? { sourceFacts: facts } : {}), ...(job.rungs ? { rungs: job.rungs } : {}) });
			// Keeps its slot while it waits for the retry
			await this.holdSlot(job, (job.nextRetryAt ?? now) + LEASE_MS);
			await this.schedule(next.delaySeconds, 'retry', job.jobId);
			return;
		}
		job.status = 'failed';
		job.finishedAt = now;
		await this.save(job);
		await this.dropStaging(job);
		await this.split.end(job.videoId, 'the job failed');
		await this.dropWork(job);
		log.error('[Transcoder] Job failed', { videoId: job.videoId, jobId: job.jobId, attempt: job.attempt, error });
		await this.report(job, { type: 'failed', error, final: true, failure, ...(facts ? { sourceFacts: facts } : {}), ...(job.rungs ? { rungs: job.rungs } : {}) });
		await this.freeSlot(job);
	}

	/** schedule() callback: next attempt of a failed job. */
	async retry(jobId: string): Promise<void> {
		const job = await this.job();
		if (!job || job.jobId !== jobId || job.status !== 'waiting_retry') return;
		// A platform failure (deploy, restart) does not use up an attempt
		if (!job.retryKeepsAttempt) job.attempt += 1;
		delete job.retryKeepsAttempt;
		delete job.nextRetryAt;
		job.status = 'running';
		job.attemptStartedAt = Date.now();
		job.lastSeenAt = job.attemptStartedAt;
		job.progress = 0;
		delete job.rungs;
		delete job.launchedAt;
		delete job.startup;
		delete job.diagnostics;
		delete job.onePassAt;
		await this.ctx.storage.delete('progressReported');
		await this.save(job);
		await this.armWatchdog();
		try {
			await this.launch(job);
		} catch (error) {
			await this.finishFailed(job, `launch: ${errorText(error)}`, false, { stage: 'start' });
		}
	}

	/**
	 * This object instance has watched or started the running job. False after a reset (a deploy
	 * resets every Durable Object): the first watchdog run then logs what became of the job.
	 */
	private watching = false;

	/** schedule() callback every minute while a job runs; also flushes unsent reports. */
	async watchdog(): Promise<void> {
		await this.flushReports();
		const active = await this.job();
		if (!active || active.status !== 'running') return;
		let status: {
			status: string;
			jobId?: string;
			error?: string;
			result?: TranscodeResult;
			diagnostics?: JobState['diagnostics'];
			failedEvent?: Extract<ContainerEvent, { type: 'failed' }>;
		} | null = null;
		// containerFetch starts a container that is not running: an empty one, only to say it has no job
		const gone = !this.ctx.container?.running;
		try {
			if (!gone) {
				const res = await this.containerFetch('http://container/status');
				if (res.ok) status = await res.json();
			}
		} catch {
			status = null;
		}
		const job = await this.job();
		if (!job || job.status !== 'running' || job.jobId !== active.jobId || job.attemptStartedAt !== active.attemptStartedAt) return;
		const now = Date.now();
		if (status?.jobId === job.jobId) {
			if (status.status === 'failed' && status.failedEvent?.jobId === job.jobId) return this.onContainerEvent(status.failedEvent);
			if (status.diagnostics) {
				const { stage, stageDetail, source, stderrTail } = sanitizeFailure(status.diagnostics as TranscodeFailure);
				job.diagnostics = { stage, stageDetail, source, stderrTail };
			}
			job.lastSeenAt = now;
			job.launchedAt ??= now;
			await this.save(job);
		}
		const verdict = watchdogVerdict(job, gone ? 'gone' : status, now);
		if (!this.watching) {
			this.watching = true;
			log.warn('[Transcoder] Running job picked up after an object reset', resumeNote(job, verdict, now));
		}
		if (verdict.kind === 'ok') {
			await this.holdSlot(job, now + LEASE_MS);
			await this.split.tend(job);
		}
		if (verdict.kind === 'ready') return this.finishReady(job, verdict.result);
		if (verdict.kind === 'failed') return this.finishFailed(job, verdict.error, verdict.fatal, {
			stage: verdict.error === 'launch_lost' ? 'start' : 'container',
			...job.diagnostics,
			stopReason: `watchdog: ${verdict.error}`,
		});
		await this.schedule(WATCHDOG_SECONDS, 'watchdog');
	}

	/**
	 * One watchdog chain per object: schedule the next run unless one is already due later (each
	 * run deletes its own row after it returns and schedules the next itself).
	 */
	private async armWatchdog(): Promise<void> {
		// Only a job this instance starts or launches arms it: not one inherited across a reset
		this.watching = true;
		if (hasWatchdogDue(this.ctx.storage.sql, Date.now())) return;
		await this.schedule(WATCHDOG_SECONDS, 'watchdog');
	}

	override async onStop(params?: { exitCode?: number; reason?: string }): Promise<void> {
		// A release's stop (143) is no fault of the helper
		if (await this.helper.stopped(describeContainerStop(params?.exitCode, params?.reason), !!params?.exitCode && params.exitCode !== 143)) return;
		const job = await this.job();
		// Our own stop after ready/failed is expected; a running job means the container died
		if (job?.status === 'running' && Date.now() - job.attemptStartedAt > 10_000) {
			// A real crash (our own teardown marks the job 'stopping' first): exit code and reason are all the container leaves
			await this.finishFailed(job, 'container_stopped', false, {
				stage: 'container',
				...job.diagnostics,
				...(params?.exitCode !== undefined ? { exitCode: params.exitCode } : {}),
				...(params ? { stopReason: describeContainerStop(params.exitCode, params.reason) } : {}),
			});
		}
	}

	override onError(error: unknown): unknown {
		// The platform's doing (no instance to give, a release replacing it): the job carries on by itself
		const platform = isContainerCapacityError(error) || /new version rollout/i.test(errorText(error));
		log[platform ? 'warn' : 'error']('[Transcoder] Container error', { error: errorText(error) });
		throw error;
	}

	/**
	 * Remux-only job (the public MP4 backfill, #1182): the progressive MP4 of a ready rendition,
	 * written beside its segments. Never touches the transcode job's state; waits ('busy') while a
	 * transcode of this video runs. The result goes to api-videos, which records it only when the
	 * rendition is still the same rev and access.
	 */
	async remuxMp4(msg: Mp4JobMessage): Promise<Mp4Outcome> {
		const current = await this.job();
		if (current && (current.status === 'running' || current.status === 'stopping' || current.status === 'waiting_retry')) return { outcome: 'busy' };
		const prefix = mediaPrefix(msg.access, msg.videoId, msg.rev);
		const startedAt = Date.now();
		const base = { videoId: msg.videoId, jobId: msg.jobId, rev: msg.rev, access: msg.access };
		let result: Mp4Outcome;
		try {
			await this.setOutboundByHosts({
				'rendition.internal': { method: 'rendition', params: { prefix } },
				'mp4.internal': { method: 'mp4', params: { prefix, videoId: msg.videoId } },
			});
			await this.startContainer('remux_mp4');
			const res = await this.containerFetch('http://container/remux', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ jobId: msg.jobId, prefix, rungs: msg.rungs }),
			});
			const body = (await res.json().catch(() => ({}))) as { mp4?: unknown; error?: string; fatal?: boolean };
			if (res.status === 409) return { outcome: 'busy' };
			const mp4 = sanitizeMp4(body.mp4);
			if (!res.ok || !mp4) throw Object.assign(new Error(body.error || `remux HTTP ${res.status}`), { fatal: !!body.fatal });
			await reportMp4Event(this.env, { ...base, type: 'ready', at: new Date().toISOString(), mp4, containerSeconds: Math.round((Date.now() - startedAt) / 1000) });
			result = { outcome: 'ready' };
		} catch (error) {
			result = { outcome: 'failed', error: errorText(error).slice(0, 300), fatal: !!(error as { fatal?: boolean })?.fatal };
			await this.abortOpenUploads(msg.videoId).catch(() => undefined);
		} finally {
			await this.stop().catch(() => undefined);
		}
		return result;
	}

	/** The hashes of a video's frames. `busy` and `unavailable` answers are waits for the caller, not failures of the video. */
	async duplicateFrames(videoId: string, durationSeconds: number, rendition?: { access: 'pub' | 'priv'; rev: string; rung: string }): Promise<Response> {
		const answer = await this.turn.run(async () => {
			try {
				await this.setOutboundByHosts(rendition ? {
					'rendition.internal': { method: 'rendition', params: { prefix: mediaPrefix(rendition.access, videoId, rendition.rev) } },
				} : { 'source.internal': { method: 'source', params: { videoId } } });
				await this.startContainer('duplicate_frames', { maxAttempts: 2 });
			} catch (error) {
				const full = isContainerCapacityError(error);
				log.warn(`[Transcoder] Duplicate frames deferred: ${full ? 'container capacity full' : 'the container did not start'}`, { videoId, error: errorText(error).slice(0, 200) });
				return Response.json({ error: full ? 'capacity_full' : 'container_not_started' }, { status: 503, headers: { 'retry-after': '15' } });
			}
			const res = await this.containerFetch('http://container/duplicate-frames', {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ durationSeconds, rung: rendition?.rung }),
			});
			return Response.json(await res.json(), { status: res.status });
		}, () => this.destroy());
		return answer ?? Response.json({ error: 'busy' }, { status: 409, headers: { 'retry-after': '15' } });
	}

	/** The short jobs that have an object of their own (`duplicates:`, `choices:`) */
	private readonly turn = new ContainerTurn();

	async extractThumbnailChoices(job: ThumbnailChoicesJob): Promise<ThumbnailChoicesOutcome> {
		const source = mediaPrefix(job.access, job.videoId, job.rev);
		const prefix = mediaPrefix('priv', job.videoId, thumbnailChoicesBackfillRev(job.jobId));
		const outcome = await this.turn.run(async (): Promise<ThumbnailChoicesOutcome> => {
			try {
				await this.setOutboundByHosts({
					'rendition.internal': { method: 'rendition', params: { prefix: source } },
					'choices.internal': { method: 'choices', params: { prefix } },
				});
				await this.startContainer('thumbnail_choices');
				const res = await this.containerFetch('http://container/thumbnail-choices', {
					method: 'POST', headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ ...job, prefix }),
				});
				if (res.status === 409) return { outcome: 'busy' };
				const body = await res.json<{ files?: string[]; error?: string }>().catch((): { files?: string[]; error?: string } => ({}));
				const files = body.files?.filter((file) => THUMBNAIL_CHOICE_FILE.test(file)) ?? [];
				if (!res.ok || new Set(files).size !== THUMBNAIL_CHOICE_COUNT) throw new Error(body.error || `Thumbnail choices HTTP ${res.status}`);
				return { outcome: 'ready', files };
			} catch (error) {
				return { outcome: 'failed', error: errorText(error).slice(0, 300) };
			}
		}, () => this.destroy());
		return outcome ?? { outcome: 'busy' };
	}

	/**
	 * Live recording review (VR9): frames and audio from a live stream's HLS VOD, no transcode. The
	 * DO is named `live:<streamId>`, so it never holds a video's transcode state. The result goes to
	 * api-videos, which queues the scan only while the stream's review is still `reviewId`.
	 */
	async extractLiveReview(msg: LiveReviewJobMessage): Promise<Mp4Outcome> {
		const source = liveVodSource(msg.vodUrl, brandOfEnv(this.env));
		if (!source) return { outcome: 'failed', error: 'bad recording url', fatal: true };
		const reviewPrefix = liveReviewPrefix(msg.streamId, msg.rev);
		let result: Mp4Outcome;
		try {
			await this.setOutboundByHosts({
				'vod.internal': { method: 'vod', params: { base: source.base } },
				'review.internal': { method: 'review', params: { prefix: reviewPrefix } },
			});
			await this.startContainer('live_review');
			const res = await this.containerFetch('http://container/review', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ videoId: msg.streamId, rev: msg.rev, input: `http://vod.internal/${source.file}`, review: msg.review, reviewPrefix }),
			});
			const body = (await res.json().catch(() => ({}))) as { manifestKey?: unknown; error?: string; fatal?: boolean };
			if (res.status === 409) return { outcome: 'busy' };
			if (!res.ok || typeof body.manifestKey !== 'string' || !body.manifestKey.startsWith(reviewPrefix)) throw Object.assign(new Error(body.error || `review HTTP ${res.status}`), { fatal: !!body.fatal });
			await reportLiveReviewMedia(this.env, msg.streamId, { reviewId: msg.reviewId, manifestKey: body.manifestKey });
			result = { outcome: 'ready' };
		} catch (error) {
			result = { outcome: 'failed', error: errorText(error).slice(0, 300), fatal: !!(error as { fatal?: boolean })?.fatal };
		} finally {
			await this.stop().catch(() => undefined);
		}
		return result;
	}

	/**
	 * Captions (AUN-CAPTIONS §5.2): a video's audio only, from the kept original or Bunny's source (or the
	 * Studio edit the message names: the kids check listens to what plays),
	 * as 16 kHz chunks under captions-work/<jobId>/ (no transcode). The DO is named
	 * `captions:<videoId>`, so it never holds a video's transcode state. api-videos then queues the
	 * transcription.
	 *
	 * Any length: the container extracts a window of CAPTION_AUDIO_WINDOW_CHUNKS chunks per call, and
	 * this keeps calling for the next window until the audio ends or the delivery's time is up
	 * (CAPTION_AUDIO_DELIVERY_MS); then it answers `more` and the queue consumer sends the job on from
	 * the next chunk. A failure retries only the window that failed.
	 */
	async extractCaptionAudio(msg: CaptionAudioJobMessage, deliveryMs = CAPTION_AUDIO_DELIVERY_MS): Promise<CaptionAudioOutcome> {
		try {
			await this.setOutboundByHosts({
				'source.internal': { method: 'source', params: { videoId: msg.videoId, ...(msg.studioSource ? { edit: msg.studioSource } : {}) } },
				'review.internal': { method: 'review', params: { prefix: msg.out } },
			});
			await this.startContainer('caption_audio');
			const result = await extractCaptionWindows(
				msg,
				async (window) => {
					const res = await this.containerFetch('http://container/audio', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ jobId: msg.jobId, videoId: msg.videoId, input: 'http://source.internal/src', prefix: msg.out, ...window }),
					});
					return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, never> };
				},
				(body) => reportCaptionAudio(this.env, msg, body),
				deliveryMs,
			);
			if (result.outcome === 'failed' || result.outcome === 'more') await this.abortOpenUploads(msg.videoId).catch(() => undefined);
			return result;
		} catch (error) {
			// The container did not start
			await this.abortOpenUploads(msg.videoId).catch(() => undefined);
			return { outcome: 'failed', error: errorText(error).slice(0, 300), fatal: !!(error as { fatal?: boolean })?.fatal, source: msg.studioSource ?? '' };
		} finally {
			await this.stop().catch(() => undefined);
		}
	}

	/**
	 * Shorts suggestions (AUN-SHORTS-SUGGEST §6): profile.v1.json for one revision, from its review audio
	 * chunks when they are still there (a fraction of the bytes), else from the kept original or Bunny's
	 * source. The DO is named `shorts-audio:<videoId>`, so it never holds a video's transcode state.
	 */
	async extractAudioProfile(msg: AudioProfileJobMessage): Promise<Mp4Outcome> {
		let result: Mp4Outcome;
		let busy = false;
		try {
			const keys = await reviewAudioKeys(this.env.MEDIA_PRIVATE, msg.videoId, msg.rev);
			const job = audioProfileRequest(msg, keys);
			await this.setOutboundByHosts({
				...(keys.length
					? { 'profilein.internal': { method: 'profilein', params: { keys } } }
					: { 'source.internal': { method: 'source', params: { videoId: msg.videoId } } }),
				'review.internal': { method: 'review', params: { prefix: msg.out } },
			});
			await this.startContainer('audio_profile');
			const res = await this.containerFetch('http://container/audio-profile', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(job),
			});
			const body = (await res.json().catch(() => ({}))) as { profileKey?: unknown; durationSec?: unknown; ms?: unknown; error?: string; fatal?: boolean };
			if (res.status === 409) {
				busy = true;
				return { outcome: 'busy' };
			}
			if (!res.ok || body.profileKey !== job.key) throw Object.assign(new Error(body.error || `audio profile HTTP ${res.status}`), { fatal: !!body.fatal });
			await reportAudioProfile(this.env, msg.jobId, { ok: true, profileKey: job.key, source: job.source, durationSec: Number(body.durationSec) || 0, ms: Number(body.ms) || 0 });
			result = { outcome: 'ready' };
		} catch (error) {
			result = { outcome: 'failed', error: errorText(error).slice(0, 300), fatal: !!(error as { fatal?: boolean })?.fatal };
			await this.abortOpenUploads(msg.videoId).catch(() => undefined);
		} finally {
			if (!busy) await this.stop().catch(() => undefined);
		}
		return result;
	}

	/**
	 * Release smoke (GET /priv/_selftest on the DO `selftest`): one real container start, timed, then
	 * stopped. Limited per deployed version by selfTestDue (the route is public); never touches a job's state.
	 */
	async selfTest(version?: string): Promise<SelfTestResult> {
		const last = await this.ctx.storage.get<SelfTestResult>('selftest');
		if (!selfTestDue(last, Date.now(), version)) return { ...last!, cached: true };
		const started = Date.now();
		const counts = selfTestRuns(last, version, started);
		const base = () => ({ startMs: Date.now() - started, at: new Date().toISOString(), version, ...counts });
		let result: SelfTestResult;
		let detail = '';
		try {
			await this.startContainer('selftest', { maxAttempts: 1 });
			const res = await this.containerFetch('http://container/status');
			const body = (await res.json().catch(() => null)) as { status?: string } | null;
			const ok = res.ok && body?.status === 'idle';
			if (!ok) detail = `status HTTP ${res.status} ${body?.status ?? ''}`.trim();
			result = { ok, ...base(), ...(ok ? {} : { error: 'container refused the job' }) };
		} catch (error) {
			detail = errorText(error).slice(0, 200);
			const reason = startFailureReason(detail);
			result = reason === 'capacity full'
				? { ok: true, ...base(), skipped: 'capacity full: every instance is transcoding' }
				: { ok: false, ...base(), error: reason };
		} finally {
			await this.stop().catch(() => undefined);
		}
		if (!result.ok) log.error('[Transcoder] Self-test: the container did not start', { ...result, detail });
		await this.ctx.storage.put('selftest', result);
		return result;
	}

	// A cancelled RPC can leave a marker behind, so each operation has an expiry.
	private studioRenderUntil = 0;
	private studioCancelUntil = 0;
	private studioExportCancelled = false;
	private studioExportDestroyed = false;

	/** One container per Studio render run. Duplicate queue deliveries try again on their next poll. */
	async renderStudioExport(job: StudioRenderJob): Promise<StudioRenderOutcome> {
		if (this.studioExportCancelled) return 'ready';
		const now = Date.now();
		if (this.studioRenderUntil > now) return 'running';
		const until = now + 60_000;
		this.studioRenderUntil = until;
		try {
			return await this.pollStudioExport(job);
		} finally {
			if (this.studioRenderUntil === until) this.studioRenderUntil = 0;
		}
	}

	async cancelStudioExport() {
		this.studioExportCancelled = true;
		while (Math.max(this.studioRenderUntil, this.studioCancelUntil) > Date.now()) {
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		if (this.studioExportDestroyed) return;
		const until = Date.now() + 60_000;
		this.studioCancelUntil = until;
		try {
			await this.destroy();
			this.studioExportDestroyed = true;
		} finally {
			if (this.studioCancelUntil === until) this.studioCancelUntil = 0;
		}
	}

	private async pollStudioExport({ videoId, exportId, runId }: StudioRenderJob): Promise<StudioRenderOutcome> {
		if (this.studioExportCancelled) return 'ready';
		const output = studioExportFileKey(videoId, exportId);
		if (await this.env.MEDIA_PRIVATE.head(output)) return 'ready';
		const object = await this.env.MEDIA_PRIVATE.get(studioExportSpecKey(videoId, exportId));
		if (!object) return 'failed';
		const spec = studioExportSpecSchema.parse(await object.json());
		if (spec.runId !== runId || this.studioExportCancelled) return 'ready';
		try {
			await this.startContainer('studio_export', { maxAttempts: 2 });
		} catch (error) {
			if (isContainerCapacityError(error)) {
				const since = (await this.ctx.storage.get<number>('studioCapacitySince')) ?? Date.now();
				await this.ctx.storage.put('studioCapacitySince', since);
				if (Date.now() - since >= STUDIO_CAPACITY_WAIT_MS) return 'capacity_gave_up';
				log.warn('[Studio export] Container capacity full; will retry', { videoId, exportId, error: errorText(error).slice(0, 200) });
				return 'capacity_full';
			}
			throw error;
		}
		await this.ctx.storage.delete('studioCapacitySince');
		if (this.studioExportCancelled) return 'ready';
		const status = await this.containerFetch('http://container/studio-export');
		if (!status.ok) throw new Error('Could not read the Studio render state');
		const state = await status.json() as { status: string };
		const counterKey = 'studioRenderStarts';
		const starts = await this.ctx.storage.get<number>(counterKey) ?? 0;
		const decision = studioRenderDecision(state.status, starts);
		if (decision === 'running') return 'running';
		if (decision === 'ready' && await this.env.MEDIA_PRIVATE.head(output)) {
			await this.stop().catch(() => undefined);
			return 'ready';
		}
		if (decision !== 'start') {
			await this.destroy().catch(() => undefined);
			return decision === 'failed' ? 'failed' : 'running';
		}
		const titles = spec.titles.map((title) => {
			const lines = studioTitleLines(title.text).map(([locale, text]) => ({ locale, text, direction: studioTitleDirection(text) }));
			const direction = lines[0]?.direction ?? 'ltr';
			const side = studioTitleSide(title.style.position === 'center' ? 'center' : spec.decor.side, direction);
			return { ...title, lines, placement: { side, direction } };
		});
		const original = studioOriginalKey(videoId);
		const originalKept = await this.env.MEDIA_PRIVATE.head(original);
		const referenced = new Set(spec.clips?.map(({ source }) => source) ?? []);
		const sources = (spec.sources ?? []).map((item, index) => referenced.has(index) ? item : null);
		await this.setOutboundByHosts({
			'source.internal': { method: 'source', params: { videoId, ...(originalKept ? { edit: 'original' as const } : {}) } },
			'studio.internal': { method: 'studio', params: { input: studioExportLogoKey(videoId, exportId), output, original, sources } },
		});

		// Durable storage survives a container stop and queue resends. Polling a live render spends no start.
		if (this.studioExportCancelled) return 'ready';
		await this.ctx.storage.put(counterKey, starts + 1);
		if (this.studioExportCancelled) return 'ready';
		const res = await this.containerFetch('http://container/studio-export', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			// A reframed Short reads only its range of the source (AUN-SHORTS-EXTRACT SE2): no full copy is kept for it
			body: JSON.stringify({ exportId, keepOriginal: !originalKept && !spec.reframe, spec: { ...spec, titles } }),
		});
		if (!res.ok) throw new Error('Could not start the Studio render');
		return 'running';
	}

	/**
	 * One audio track (AUN-MULTI-AUDIO MA5): the uploaded file or a stream of the video's own file,
	 * padded or cut to the video, → track.m4a in the originals bucket; review chunks when asked. The
	 * DO is named `audio:<videoId>`, so it never holds the video's transcode state.
	 */
	async prepareAudioTrack(msg: AudioTrackJobMessage): Promise<Mp4Outcome> {
		const out = audioTrackFileKey(msg.videoId, msg.trackId);
		let result: Mp4Outcome;
		try {
			const fromUpload = msg.source.type === 'upload';
			await this.setOutboundByHosts({
				...(msg.source.type === 'upload'
					? { 'audioin.internal': { method: 'audioin', params: { videoId: msg.videoId, trackId: msg.trackId, uploadId: msg.source.uploadId, bytes: msg.source.bytes } } }
					: { 'source.internal': { method: 'source', params: { videoId: msg.videoId } } }),
				'audioout.internal': { method: 'audioout', params: { key: out } },
				...(msg.reviewPrefix ? { 'review.internal': { method: 'review', params: { prefix: msg.reviewPrefix } } } : {}),
			});
			await this.startContainer('audio_track');
			const res = await this.containerFetch('http://container/audio-track', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					jobId: msg.jobId,
					videoId: msg.videoId,
					trackId: msg.trackId,
					input: fromUpload ? 'http://audioin.internal/src' : 'http://source.internal/src',
					...(msg.source.type === 'source_stream' ? { stream: msg.source.streamIndex } : {}),
					durationSeconds: msg.durationSeconds,
					out,
					...(msg.reviewPrefix ? { reviewPrefix: msg.reviewPrefix } : {}),
				}),
			});
			const body = (await res.json().catch(() => ({}))) as { durationSeconds?: unknown; reviewManifestKey?: unknown; error?: string; fatal?: boolean };
			if (res.status === 409) return { outcome: 'busy' };
			if (!res.ok) throw Object.assign(new Error(body.error || `audio track HTTP ${res.status}`), { fatal: !!body.fatal });
			const manifest = typeof body.reviewManifestKey === 'string' && msg.reviewPrefix && body.reviewManifestKey.startsWith(msg.reviewPrefix) ? body.reviewManifestKey : undefined;
			await reportAudioTrack(this.env, msg.videoId, msg.trackId, { jobId: msg.jobId, ok: true, durationSeconds: Number(body.durationSeconds) || msg.durationSeconds, ...(manifest ? { reviewManifestKey: manifest } : {}) });
			result = { outcome: 'ready' };
		} catch (error) {
			result = { outcome: 'failed', error: errorText(error).slice(0, 300), fatal: !!(error as { fatal?: boolean })?.fatal };
			await this.abortOpenUploads(msg.videoId).catch(() => undefined);
		} finally {
			await this.stop().catch(() => undefined);
		}
		return result;
	}

	/** The source file's audio streams (multi-track sources), on the DO `audio:<videoId>`. */
	async probeAudio(msg: AudioProbeJobMessage): Promise<Mp4Outcome> {
		let result: Mp4Outcome;
		try {
			await this.setOutboundByHosts({ 'source.internal': { method: 'source', params: { videoId: msg.videoId } } });
			await this.startContainer('audio_probe');
			const res = await this.containerFetch('http://container/audio-probe', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ jobId: msg.jobId, videoId: msg.videoId }),
			});
			const body = (await res.json().catch(() => ({}))) as { streams?: unknown; error?: string };
			if (!res.ok) throw new Error(body.error || `audio probe HTTP ${res.status}`);
			await reportAudioProbe(this.env, msg.videoId, { jobId: msg.jobId, ok: true, streams: sanitizeDetectedStreams(body.streams) });
			result = { outcome: 'ready' };
		} catch (error) {
			result = { outcome: 'failed', error: errorText(error).slice(0, 300), fatal: false };
		} finally {
			await this.stop().catch(() => undefined);
		}
		return result;
	}

	/**
	 * The demuxed multi-audio package (MA2/MA3) of a ready rendition, beside its files under a/ and
	 * master_a<version>.m3u8. On the video's own DO: waits ('busy') while a transcode runs. The result
	 * goes to api-videos, which plays it only while the rendition is still the same rev and access.
	 */
	async packageAudio(msg: AudioPackageJobMessage): Promise<Mp4Outcome> {
		const current = await this.job();
		if (current && (current.status === 'running' || current.status === 'stopping' || current.status === 'waiting_retry')) return { outcome: 'busy' };
		const prefix = mediaPrefix(msg.access, msg.videoId, msg.rev);
		let result: Mp4Outcome;
		try {
			await this.setOutboundByHosts({
				'rendition.internal': { method: 'rendition', params: { prefix } },
				'trackin.internal': { method: 'trackin', params: { videoId: msg.videoId, trackIds: msg.tracks.map((t) => t.id).filter((id) => id !== 'orig') } },
				'pkg.internal': { method: 'pkg', params: { prefix } },
			});
			await this.startContainer('audio_package');
			const res = await this.containerFetch('http://container/audio-package', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ jobId: msg.jobId, prefix, version: msg.version, tracks: msg.tracks }),
			});
			const body = (await res.json().catch(() => ({}))) as { master?: unknown; trackIds?: unknown; error?: string; fatal?: boolean };
			if (res.status === 409) return { outcome: 'busy' };
			const trackIds = Array.isArray(body.trackIds) ? body.trackIds.filter((id): id is string => typeof id === 'string' && msg.tracks.some((t) => t.id === id)) : [];
			if (!res.ok || body.master !== `master_a${msg.version}.m3u8` || !trackIds.length) throw Object.assign(new Error(body.error || `audio package HTTP ${res.status}`), { fatal: !!body.fatal });
			await reportAudioPackage(this.env, msg.videoId, { jobId: msg.jobId, rev: msg.rev, access: msg.access, ok: true, master: body.master, trackIds });
			result = { outcome: 'ready' };
		} catch (error) {
			result = { outcome: 'failed', error: errorText(error).slice(0, 300), fatal: !!(error as { fatal?: boolean })?.fatal };
			await this.abortOpenUploads(msg.videoId).catch(() => undefined);
		} finally {
			await this.stop().catch(() => undefined);
		}
		return result;
	}

	/** Admin/diagnostics: the job as stored. */
	async jobState(): Promise<JobState | null> {
		return (await this.job()) ?? null;
	}

	/**
	 * The queue consumer could not start `jobId` (handleTranscodeStart): kept so the admin's
	 * troubleshooting panel shows the delivery count, the next try and why (the job itself is not
	 * stored until a start succeeds).
	 */
	async noteStartFailure(jobId: string, error: string, deliveries: number): Promise<void> {
		const current = await this.job();
		// A newer job already runs here: an older message's failure explains nothing
		if (current && current.jobId !== jobId && (current.status === 'running' || current.status === 'waiting_retry')) return;
		await this.ctx.storage.put('startFailure', startFailureNote(jobId, error, deliveries, Date.now()));
	}

	/** Admin troubleshooting view: the job, the last failed start and this object's id (the Containers API names it). */
	async troubleshootState(): Promise<{ job: TranscoderJobView | null; startFailure: TranscodeStartFailure | null; durableObjectId: string }> {
		const job = await this.job();
		const startFailure = (await this.ctx.storage.get<TranscodeStartFailure>('startFailure')) ?? null;
		const split = job ? await this.split.view(job.jobId) : null;
		return { job: job ? { ...jobView(job), ...(split ? { split: { done: split.done, total: split.total, machines: split.machines, secondsLeft: split.secondsLeft } } : {}) } : null, startFailure, durableObjectId: this.ctx.id.toString() };
	}

	/**
	 * Admin "Cancel" (videos admin → Delivery): stops the container, marks the job cancelled (so a
	 * pending retry and any later delivery of it do nothing) and deletes its partial output. A job
	 * that never started gets a cancelled stand-in for the same reason. Idempotent.
	 */
	async cancelJob(input: { videoId: string; jobId: string; rev: string; access: 'pub' | 'priv'; queuedAt: string }): Promise<'cancelled' | 'already_finished'> {
		const current = await this.job();
		const now = Date.now();
		if (current && current.jobId === input.jobId) {
			if (current.status === 'ready' || current.status === 'failed') return 'already_finished';
			if (current.status === 'cancelled') return 'cancelled';
			current.priorSeconds = containerSeconds(current, now);
			// Before destroy(): onStop must see our own teardown, not a crash
			current.status = 'cancelled';
			current.error = 'cancelled';
			current.finishedAt = now;
			delete current.nextRetryAt;
			await this.save(current);
			await this.split.end(current.videoId, 'the job was cancelled');
			await this.destroy().catch(() => undefined);
			await this.abortOpenUploads(current.videoId).catch(() => undefined);
			await deletePrefix(bucketFor(this.env, current.prefix), `${current.prefix}/`).catch((e) => log.warn('[Transcoder] Cancel cleanup failed', { videoId: current.videoId, error: errorText(e) }));
			if (current.reviewPrefix) await deletePrefix(this.env.MEDIA_PRIVATE, current.reviewPrefix).catch(() => undefined);
			await this.dropStaging(current);
			await this.dropWork(current);
			await this.freeSlot(current);
		} else {
			// Never started here (or an older job is stored): a stand-in makes later deliveries duplicates
			const stub = cancelledJob(input, now);
			await this.save(stub);
			await deletePrefix(bucketFor(this.env, stub.prefix), `${stub.prefix}/`).catch(() => undefined);
		}
		await this.ctx.storage.delete('startFailure');
		log.warn('[Transcoder] Job cancelled by an admin', { videoId: input.videoId, jobId: input.jobId });
		return 'cancelled';
	}

	/** Admin "Retry now": runs a scheduled retry at once. Anything else is left alone. */
	async retryNow(jobId: string): Promise<'started' | 'not_waiting'> {
		const job = await this.job();
		if (!job || job.jobId !== jobId || job.status !== 'waiting_retry') return 'not_waiting';
		await this.retry(jobId);
		return 'started';
	}

	// -----------------------------------------------------------------------
	// Slots (the admin's max concurrent transcodes, slot-state.ts): never fail the job over them
	// -----------------------------------------------------------------------

	private async holdSlot(job: JobState, until: number): Promise<void> {
		await slotsOf(this.env)
			.renew(job.videoId, job.jobId, until)
			.catch((e: unknown) => log.warn('[Transcoder] Could not renew the slot', { videoId: job.videoId, jobId: job.jobId, error: errorText(e) }));
	}

	private async freeSlot(job: JobState): Promise<void> {
		await slotsOf(this.env)
			.release(job.videoId, job.jobId)
			.catch((e: unknown) => log.warn('[Transcoder] Could not free the slot', { videoId: job.videoId, jobId: job.jobId, error: errorText(e) }));
	}

	// -----------------------------------------------------------------------
	// Reports to api-videos: kept until delivered (the watchdog resends)
	// -----------------------------------------------------------------------

	private async report(job: JobState, ev: Pick<TranscodeJobEvent, 'type' | 'progress' | 'result' | 'error' | 'final' | 'failure' | 'sourceFacts' | 'rungs' | 'startup'>): Promise<void> {
		const event: TranscodeJobEvent = {
			videoId: job.videoId,
			jobId: job.jobId,
			at: new Date().toISOString(),
			attempt: job.attempt,
			containerSeconds: containerSeconds(job, Date.now()) + await this.split.seconds(job.jobId),
			instanceType: this.env.TRANSCODER_INSTANCE ?? 'standard-4',
			...ev,
		};
		try {
			await reportEvent(this.env, event);
		} catch (error) {
			if (ev.type === 'progress') return;
			log.warn('[Transcoder] Report failed; will resend', { videoId: job.videoId, type: ev.type, error: errorText(error) });
			const pending = (await this.ctx.storage.get<TranscodeJobEvent[]>('pendingReports')) ?? [];
			pending.push(event);
			await this.ctx.storage.put('pendingReports', pending.slice(-10));
			if (job.status !== 'running') await this.schedule(WATCHDOG_SECONDS, 'watchdog');
		}
	}

	private async flushReports(): Promise<void> {
		const pending = (await this.ctx.storage.get<TranscodeJobEvent[]>('pendingReports')) ?? [];
		if (!pending.length) return;
		const left: TranscodeJobEvent[] = [];
		for (const ev of pending) {
			try {
				await reportEvent(this.env, ev);
			} catch {
				left.push(ev);
			}
		}
		await this.ctx.storage.put('pendingReports', left);
		const job = await this.job();
		if (left.length && job?.status !== 'running') await this.schedule(5 * WATCHDOG_SECONDS, 'watchdog');
	}
}

objectRunsForTenant(Transcoder);

type AnyHandler = (req: Request, env: Env, ctx: OutboundHandlerContext<{ tenant?: string }>) => Promise<Response>;

/** A handler run for its job's tenant (setOutboundByHosts). Without one the job is Al Ummah Now's. */
const tenantHandler = (handler: AnyHandler): AnyHandler => (req, env, ctx) => {
	const tenant = ctx.params?.tenant ?? DEFAULT_TENANT_ID;
	return runWithTenant(tenant, () => handler(req, tenantEnv(env, tenant), ctx));
};

// Through Container's static setter, which registers them by name for setOutboundByHosts
Transcoder.outboundHandlers = Object.fromEntries(
	Object.entries(Transcoder.handlers).map(([name, handler]) => [name, tenantHandler(handler as never)]),
) as never;
