/**
 * Shorts suggestions (AUN-SHORTS-SUGGEST §6): the `audio_profile` job. The queue consumer runs
 * Transcoder.extractAudioProfile on the DO `shorts-audio:<videoId>` (never the video's transcode DO),
 * which reads the cheapest audio there is (the revision's review chunks, else the source) and has the
 * container write `shorts-audio/<videoId>/<rev>/profile.v1.json`. Same retry and give-up rules as
 * caption audio (handleCaptionAudioJob): busy → later, failed → backoff, last try → api-videos is told.
 */
import { isMediaRev, type AudioProfileJobMessage, type AudioProfileReport } from '@al-ummah/shared-types';
import { errorText, log, type Env } from './env';
import { liveReviewQueueAction } from './jobs';
import { reportAudioProfile } from './videos-api';
import type { Mp4Outcome } from './transcoder';

/** At most this many review chunks (10 minutes each): more than 10 hours reads the source instead. */
export const MAX_PROFILE_CHUNKS = 64;

/**
 * The review audio chunk keys of one revision, in order, from its review manifest
 * (`review/<videoId>/<rev>/manifest.json`, review.mjs manifestFor), or [] when there are none to use.
 */
export async function reviewAudioKeys(bucket: Pick<R2Bucket, 'get'>, videoId: string, rev: string): Promise<string[]> {
	if (!isMediaRev(rev)) return [];
	const prefix = `review/${videoId}/${rev}/`;
	let manifest: { videoId?: unknown; rev?: unknown; audio?: unknown };
	try {
		const object = await bucket.get(`${prefix}manifest.json`);
		if (!object) return [];
		manifest = await object.json();
	} catch (error) {
		log.warn('[AudioProfile] Review manifest unreadable; reading the source', { videoId, rev, error: errorText(error) });
		return [];
	}
	if (manifest.videoId !== videoId || manifest.rev !== rev || !Array.isArray(manifest.audio)) return [];
	const keys = manifest.audio.map((item: { key?: unknown }) => item?.key);
	const ok = keys.length > 0 && keys.length <= MAX_PROFILE_CHUNKS
		&& keys.every((key, i) => key === `${prefix}audio/${String(i).padStart(3, '0')}.mp3`);
	return ok ? (keys as string[]) : [];
}

/** What the container is asked to do for this job (POST /audio-profile, checked again there). */
export function audioProfileRequest(msg: AudioProfileJobMessage, chunkKeys: string[]) {
	const review = chunkKeys.length > 0;
	return {
		jobId: msg.jobId,
		videoId: msg.videoId,
		rev: msg.rev,
		source: review ? 'review' as const : 'original' as const,
		inputs: review ? chunkKeys.map((_, i) => `http://profilein.internal/${i}`) : ['http://source.internal/src'],
		key: `${msg.out}profile.v1.json`,
	};
}

/** GET http://profilein.internal/<n> → the n-th chunk of the job (read only, nothing else). */
export async function serveProfileChunk(req: Request, bucket: Pick<R2Bucket, 'get'>, keys: string[]): Promise<Response> {
	if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('method', { status: 405 });
	const m = /^\/(0|[1-9]\d?)$/.exec(new URL(req.url).pathname);
	const key = m ? keys[Number(m[1])] : undefined;
	if (!key) return new Response('not a chunk of the job', { status: 403 });
	const object = await bucket.get(key);
	if (!object) return new Response('missing', { status: 404 });
	const headers = { 'content-type': 'audio/mpeg', 'content-length': String(object.size) };
	return new Response(req.method === 'HEAD' ? null : object.body, { headers });
}

type ProfileStub = { extractAudioProfile(msg: AudioProfileJobMessage): Promise<Mp4Outcome> };
export type AudioProfileDeps = {
	stub: (env: Env, videoId: string) => ProfileStub;
	report: (env: Env, jobId: string, body: AudioProfileReport) => Promise<void>;
};
const defaultDeps: AudioProfileDeps = {
	stub: (env, videoId) => env.TRANSCODER.get(env.TRANSCODER.idFromName(`shorts-audio:${videoId}`)) as unknown as ProfileStub,
	report: reportAudioProfile,
};

/** The queue side of an `audio_profile` message (see the file comment). */
export async function handleAudioProfileJob(msg: Message<AudioProfileJobMessage>, env: Env, deps: AudioProfileDeps = defaultDeps): Promise<void> {
	const job = msg.body;
	let result: Mp4Outcome;
	try {
		result = await deps.stub(env, job.videoId).extractAudioProfile(job);
	} catch (error) {
		result = { outcome: 'failed', error: errorText(error).slice(0, 300), fatal: false };
	}
	const action = liveReviewQueueAction(result, msg.attempts);
	if (!action.ack) {
		if (result.outcome === 'failed') log.warn('[MediaQueue] Audio profile failed; retrying', { jobId: job.jobId, videoId: job.videoId, attempts: msg.attempts, error: result.error });
		msg.retry({ delaySeconds: action.delaySeconds });
		return;
	}
	if (action.giveUp && result.outcome === 'failed') {
		log.error('[MediaQueue] Audio profile gave up', { jobId: job.jobId, videoId: job.videoId, attempts: msg.attempts, error: result.error });
		try {
			await deps.report(env, job.jobId, { ok: false, error: result.error || 'profile failed', retryable: !result.fatal });
		} catch (error) {
			// api-videos unreachable: keep the message so the run does not hang in "profiling"
			log.warn('[MediaQueue] Could not report the audio profile failure; retrying', { jobId: job.jobId, error: errorText(error) });
			msg.retry({ delaySeconds: 300 });
			return;
		}
	}
	msg.ack();
}
