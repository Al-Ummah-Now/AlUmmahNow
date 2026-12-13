/**
 * Dubs on the jobs dashboard (docs/admin/JOBS-DASHBOARD.md). Their state lives in the video's R2 object, where no
 * trigger can see it, so each change is sent. Read from the stored object: the dashboard says what the video says.
 */
import { emitJob, jobReason, type AudioPackageState, type AudioTrack, type ExecutionContextLike, type JobsQueueEnv, type JobState } from '@al-ummah/shared-types';

interface DubbedVideo {
	id: string;
	channelId?: string;
}
const ms = (iso: string | undefined, otherwise: number): number => (iso ? Date.parse(iso) || otherwise : otherwise);

/** `ended` overrides what the track says: a deleted track's job is over */
export function emitTrackJob(env: JobsQueueEnv, ctx: ExecutionContextLike | undefined, video: DubbedVideo, track: AudioTrack, now: Date, ended?: 'cancelled'): Promise<boolean> {
	const at = now.getTime();
	const attempts = track.attempts ?? 0;
	const state: JobState = ended ?? (track.status === 'failed' ? 'failed' : track.status === 'ready' ? 'succeeded' : attempts > 0 ? 'retrying' : 'queued');
	return emitJob(env, ctx, {
		id: `dub_track:${video.id}:${track.id}`,
		src: 'dub_track',
		pipeline: 'dub',
		kind: 'audio-track',
		item: { kind: 'video', id: video.id },
		channelId: video.channelId ?? null,
		state,
		phase: track.language,
		reason: state === 'failed' || state === 'retrying' ? jobReason(track.error) : null,
		attempt: state === 'queued' ? 0 : Math.max(1, attempts),
		run: track.jobId ?? null,
		createdAt: ms(track.createdAt, at),
		updatedAt: at,
		ref: { videoId: video.id, trackId: track.id },
	});
}

export function emitPackageJob(env: JobsQueueEnv, ctx: ExecutionContextLike | undefined, video: DubbedVideo, pkg: AudioPackageState, now: Date, ended?: 'cancelled'): Promise<boolean> {
	const at = now.getTime();
	const attempts = pkg.attempts ?? 0;
	const state: JobState = ended ?? (pkg.status === 'failed' ? 'failed' : pkg.status === 'ready' ? 'succeeded' : pkg.status === 'building' ? 'running' : attempts > 0 ? 'retrying' : 'queued');
	return emitJob(env, ctx, {
		id: `dub_package:${video.id}`,
		src: 'dub_package',
		pipeline: 'dub',
		kind: 'audio-package',
		item: { kind: 'video', id: video.id },
		channelId: video.channelId ?? null,
		state,
		reason: state === 'failed' || state === 'retrying' ? jobReason(pkg.error) : null,
		attempt: state === 'queued' ? 0 : Math.max(1, attempts),
		run: pkg.jobId,
		createdAt: ms(pkg.queuedAt, at),
		updatedAt: at,
		ref: { videoId: video.id },
	});
}
