/**
 * Calls to api-videos over the service binding (X-API-Key = INTERNAL_API_KEY).
 *
 *   GET  /internal/media/source/:videoId   → { url }  the original upload (Bunny "original", signed)
 *   POST /internal/media/events            TranscodeJobEvent → the video record
 *   POST /internal/media/mp4               Mp4JobEvent (remux-only job) → the video record
 *   POST /internal/media/women[/work]      the version with only the women blurred (women-run.ts): what to make, and how it ended
 *   POST /internal/review/livestream/:id/media  a live recording's review media (VR9)
 *   POST /internal/captions/jobs/:jobId/audio    a caption job's extracted audio (AUN-CAPTIONS §5.2)
 *   POST /internal/shorts/jobs/:jobId/audio-profile  a video's audio profile for Shorts suggestions (AUN-SHORTS-SUGGEST §6)
 *   POST /internal/audio-tracks/:videoId/:trackId/prepared   a normalised audio track (AUN-MULTI-AUDIO)
 *   POST /internal/audio-tracks/:videoId/package             the demuxed multi-audio package
 *   POST /internal/audio-tracks/:videoId/detected            the source file's audio streams
 */
import type { AudioPackageReport, AudioProbeReport, AudioProfileReport, AudioTrackReport, CaptionAudioJobMessage, CaptionAudioReport, LiveVodReviewMediaRequest, Mp4JobEvent, ThumbnailChoicesJob, ThumbnailChoicesReport, TranscodeJobEvent, WomenJobMessage, WomenReport, WomenWork } from '@al-ummah/shared-types';
import { secret, type Env } from './env';
import { tenantMap, womenWorkOf } from '@al-ummah/shared-types';

const ORIGIN = 'https://videos.internal';

async function call(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
	const key = await secret(env.INTERNAL_API_KEY, 'INTERNAL_API_KEY');
	const headers = new Headers(init.headers);
	headers.set('X-API-Key', key);
	return env.VIDEOS.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }));
}

const sources = tenantMap<string, { at: number; urls: string[] }>();
const SOURCE_TTL_MS = 30 * 60 * 1000;

/** Signed source candidates (original first, then MP4 fallbacks), cached 30 min per isolate (signatures live 6 h). */
export async function sourceCandidates(env: Env, videoId: string): Promise<string[]> {
	const hit = sources.get(videoId);
	if (hit && Date.now() - hit.at < SOURCE_TTL_MS) return hit.urls;
	const res = await call(env, `/internal/media/source/${encodeURIComponent(videoId)}`);
	if (res.status === 404) return [];
	if (!res.ok) throw new Error(`api-videos source ${videoId}: HTTP ${res.status}`);
	const body = (await res.json()) as { url?: string; candidates?: string[] };
	const urls = body.candidates?.length ? body.candidates : body.url ? [body.url] : [];
	sources.set(videoId, { at: Date.now(), urls });
	if (sources.size > 200) sources.delete(sources.keys().next().value!);
	return urls;
}

/** Report a job event; throws when api-videos did not take it (the caller keeps it for later). */
export async function reportEvent(env: Env, event: TranscodeJobEvent): Promise<void> {
	const res = await call(env, '/internal/media/events', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(event),
	});
	if (!res.ok) throw new Error(`api-videos event ${event.type} for ${event.videoId}: HTTP ${res.status}`);
}

/** Report a remux-only job's end; throws when api-videos did not take it. */
export async function reportMp4Event(env: Env, event: Mp4JobEvent): Promise<void> {
	const res = await call(env, '/internal/media/mp4', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(event),
	});
	if (!res.ok) throw new Error(`api-videos mp4 event ${event.type} for ${event.videoId}: HTTP ${res.status}`);
}

/** What the blurred version of a video is made from now; null: nobody wants it any more. Throws when that can't be told. */
export async function askWomenWork(env: Env, job: Pick<WomenJobMessage, 'videoId' | 'jobId'>): Promise<WomenWork | null> {
	const res = await call(env, '/internal/media/women/work', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoId: job.videoId, jobId: job.jobId }) });
	if (!res.ok) throw new Error(`api-videos women work for ${job.videoId}: HTTP ${res.status}`);
	const { work } = (await res.json()) as { work: unknown };
	const wanted = work === null ? null : womenWorkOf(work);
	if (work !== null && !wanted) throw new Error(`api-videos women work for ${job.videoId}: not understood`);
	return wanted;
}

/** Whether the version that is being made is still wanted. Throws when that can't be told. */
export async function askWomenWanted(env: Env, { videoId, jobId }: Pick<WomenJobMessage, 'videoId' | 'jobId'>): Promise<boolean> {
	const res = await call(env, '/internal/media/women/wanted', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoId, jobId }) });
	if (!res.ok) throw new Error(`api-videos women wanted for ${videoId}: HTTP ${res.status}`);
	return ((await res.json()) as { wanted?: unknown }).wanted !== false;
}

export const reportWomen = (env: Env, report: WomenReport) => post(env, '/internal/media/women', report, `women ${report.type} for ${report.videoId}`);

export async function activeThumbnailChoicesJob(env: Env, job: ThumbnailChoicesJob): Promise<ThumbnailChoicesJob | null> {
	const res = await call(env, '/internal/media/thumbnail-choices/active', {
		method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(job),
	});
	if (!res.ok) throw new Error(`Thumbnail choices status: HTTP ${res.status}`);
	const result = await res.json<{ job: ThumbnailChoicesJob | null }>();
	return result.job;
}

export const reportThumbnailChoices = (env: Env, body: ThumbnailChoicesReport) =>
	post(env, '/internal/media/thumbnail-choices/report', body, `thumbnail choices ${body.job.videoId}`);

/** A live recording's review media are ready (or extraction failed): api-videos queues the scan. */
export async function reportLiveReviewMedia(env: Env, streamId: string, body: LiveVodReviewMediaRequest): Promise<void> {
	const res = await call(env, `/internal/review/livestream/${encodeURIComponent(streamId)}/media`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
	// 409: a newer recording replaced this review; nothing to do
	if (!res.ok && res.status !== 409) throw new Error(`api-videos live review media for ${streamId}: HTTP ${res.status}`);
}

/**
 * Says that a caption job's extraction is in hand, before each delivery's work: a long one gives no other sign for as
 * long as it takes, and api-videos counts a job that is silent for days as lost. False when nobody waits for the audio
 * any more (the job ended, was cancelled, or was sent again meanwhile). Any other answer is no reason not to extract.
 */
export async function captionAudioWanted(env: Env, job: Pick<CaptionAudioJobMessage, 'jobId' | 'run'>): Promise<boolean> {
	try {
		const res = await call(env, `/internal/captions/jobs/${encodeURIComponent(job.jobId)}/progress`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ status: 'extracting', ...(job.run === undefined ? {} : { run: job.run }) }),
		});
		return res.status !== 409 && res.status !== 404;
	} catch {
		return true;
	}
}

/** A caption job's audio is ready (or could not be extracted): api-videos queues the transcription or fails the job. */
export async function reportCaptionAudio(env: Env, job: Pick<CaptionAudioJobMessage, 'jobId' | 'run'>, body: CaptionAudioReport): Promise<void> {
	const { jobId, run } = job;
	const res = await call(env, `/internal/captions/jobs/${encodeURIComponent(jobId)}/audio`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ ...body, ...(run === undefined ? {} : { run }) }),
	});
	// 409: the job was cancelled or already finished; nothing to do
	if (!res.ok && res.status !== 409) throw new Error(`api-videos caption audio for ${jobId}: HTTP ${res.status}`);
}

/** A video's audio profile was written (or could not be): api-videos moves the suggestion run on. */
export async function reportAudioProfile(env: Env, jobId: string, body: AudioProfileReport): Promise<void> {
	const res = await call(env, `/internal/shorts/jobs/${encodeURIComponent(jobId)}/audio-profile`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
	// 409: the run was cancelled or already finished; nothing to do
	if (!res.ok && res.status !== 409) throw new Error(`api-videos audio profile for ${jobId}: HTTP ${res.status}`);
}

async function post(env: Env, path: string, body: unknown, what: string): Promise<void> {
	const res = await call(env, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
	// Stale or already applied reports are answered 200; anything else is kept and resent
	if (!res.ok) throw new Error(`api-videos ${what}: HTTP ${res.status}`);
}

/** An audio track was normalised (or gave up): api-videos queues its review and the package. */
export const reportAudioTrack = (env: Env, videoId: string, trackId: string, body: AudioTrackReport) =>
	post(env, `/internal/audio-tracks/${encodeURIComponent(videoId)}/${encodeURIComponent(trackId)}/prepared`, body, `audio track ${videoId}/${trackId}`);

/** The package was written (or gave up): api-videos switches playback to the new master. */
export const reportAudioPackage = (env: Env, videoId: string, body: AudioPackageReport) =>
	post(env, `/internal/audio-tracks/${encodeURIComponent(videoId)}/package`, body, `audio package ${videoId}`);

/** The source file's audio streams (Studio offers them as tracks). */
export const reportAudioProbe = (env: Env, videoId: string, body: AudioProbeReport) =>
	post(env, `/internal/audio-tracks/${encodeURIComponent(videoId)}/detected`, body, `audio probe ${videoId}`);
