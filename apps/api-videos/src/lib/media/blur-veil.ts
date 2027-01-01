/**
 * The fully blurred version of a video (`womenBlur.veil`; docs/features/blur-women.md §The fully blurred version): queued
 * once an encode is ready, made by apps/media (veil-run.ts), put on the record here. Nothing of it happens while the
 * `blurWomen` switch is off.
 *
 * Each job has a note in `global_settings` (`ops/blur-veils/<videoId>.json`) until its version is on the record, so a job
 * that is lost or failed is found again by sweepVeils. The files always go to the private folder first: whoever
 * puts them on the record moves them to the public one (r2-delivery.ts), or deletes them.
 */
import {
	audibleTracksOf,
	blurRenditions,
	isMediaRev,
	isMediaVideoId,
	MEDIA_MAX_EDGE_TTL_SECONDS,
	newMediaRev,
	ORIGINAL_AUDIO_TRACK_ID,
	packagedAudioTracks,
	reportNeedsAction,
	resolveNeedsAction,
	scrubMediaText,
	type ErrorReporterEnv,
	type ExecutionContextLike,
	type RetiredR2Rendition,
	type VeilJobMessage,
	type VeilReport,
	type VeilWork,
} from '@al-ummah/shared-types';
import { blurWomenOn } from '../blur-women';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { releaseNotice } from './blur-notice';
import { deleteRendition, followUpRenditions, type MediaEnv, type MediaVideo } from './r2-delivery';

export type VeilEnv = MediaEnv & ErrorReporterEnv;
type VeilVideo = MediaVideo & { csamTakedown?: unknown };

const NOTES = 'ops/blur-veils/';
const noteKey = (videoId: string) => `${NOTES}${videoId}.json`;
const needsActionKey = (videoId: string) => `blur-veil:${videoId}`;
/** One item for all: each video that waits for money would else be an item of its own */
const LIMIT_KEY = 'blur-veil-limit';
export const VEIL_RETRY_PATH = '/internal/media/veil/retry';

/** Without word for this long, a job is sent again. The same job: where it still goes on, that changes nothing */
export const VEIL_LOST_MS = 2 * 3600 * 1000;
/** A failed one is tried again after this */
export const VEIL_AGAIN_MS = 24 * 3600 * 1000;
const MAX_SENT = 3;
/** Days on which a failed one is tried again by itself. One that waits for money is tried every day */
const MAX_AGAIN = 3;
const SWEEP_JOBS = 200;
const SWEEP_PAGES = 10;

interface Note {
	jobId: string;
	rev: string;
	/** The clear rendition it is made from */
	of: string;
	/** Sent at, and how often */
	at: number;
	sent: number;
	failed?: { at: number; limit?: boolean };
	/** Tries after a failure that nobody asked for */
	again?: number;
	/** The clear version's master whose separate sound tracks it is made with, and their ids */
	audio?: { of: string; trackIds: string[] };
}

const repo = (env: VeilEnv) => new R2Repository<VeilVideo>(env.videos);

async function readNote(env: VeilEnv, videoId: string): Promise<Note | null> {
	const note = (await (await env.global_settings!.get(noteKey(videoId)))?.json().catch(() => null)) as Partial<Note> | null | undefined;
	return note && typeof note.jobId === 'string' && typeof note.rev === 'string' && isMediaRev(note.rev) && typeof note.of === 'string' && typeof note.at === 'number' ? { sent: 1, ...note } as Note : null;
}
const writeNote = (env: VeilEnv, videoId: string, note: Note) => env.global_settings!.put(noteKey(videoId), JSON.stringify(note), { httpMetadata: { contentType: 'application/json' } });
const dropNote = (env: VeilEnv, videoId: string) => env.global_settings!.delete(noteKey(videoId));

/** The newest encode that is finished: while another is made, the one before */
const finished = ({ r2 }: VeilVideo) => (r2?.status === 'ready' ? r2 : r2?.previous);

/** The finished encode that has no fully blurred version of its own yet, or one without the separate sound tracks it has now. Null: nothing is to be made. */
export function veilMissing(video: VeilVideo | null): ({ of: string } & Omit<VeilWork, 'rev'>) | null {
	if (!video?.womenBlur || video.isDeleted || video.csamTakedown) return null;
	const now = finished(video);
	if (!now?.result) return null;
	const { veil } = video.womenBlur;
	const pkg = video.audioPackage;
	const tracks = pkg?.rev === now.rev ? packagedAudioTracks(video) : [];
	// The original alone is the sound it has anyway
	const audio = pkg?.master && tracks.some((t) => t.id !== ORIGINAL_AUDIO_TRACK_ID) ? { of: pkg.master, tracks: tracks as NonNullable<VeilWork['audio']>['tracks'] } : undefined;
	if (veil?.of === now.rev && (!audio || veil.audio?.of === audio.of)) return null;
	return { of: now.rev, source: { rev: now.rev, access: now.access }, durationSeconds: now.result.durationSeconds || 0, ...(audio ? { audio } : {}) };
}

const send = (env: VeilEnv, videoId: string, jobId: string) => env.TRANSCODE_QUEUE!.send({ kind: 'blur_veil', videoId, jobId } satisfies VeilJobMessage);

/** Queues the job for a video that needs it. `force`: whatever is under way or failed. */
export async function queueVeil(env: VeilEnv, videoId: string, { force = false, again, now = Date.now() }: { force?: boolean; again?: number; now?: number } = {}): Promise<{ queued: boolean; why?: string }> {
	if (!env.TRANSCODE_QUEUE || !env.global_settings) return { queued: false, why: 'not bound' };
	if (!(await blurWomenOn(env))) return { queued: false, why: 'switched off' };
	const missing = veilMissing(await repo(env).getObject(videoId));
	if (!missing) return { queued: false, why: 'nothing to make' };
	const before = await readNote(env, videoId);
	// Also when other sound tracks came meanwhile: a picture first, and they are asked for when it is there
	if (!force && before?.of === missing.of) return { queued: false, why: 'already queued' };
	// Of a job that is no longer waited for. What it still writes goes when it tells that it is done
	if (before) await deleteRendition(env, videoId, 'priv', before.rev);
	const note: Note = { jobId: crypto.randomUUID(), rev: newMediaRev(), of: missing.of, at: now, sent: 1, ...(again ? { again } : {}) };
	// Before the message: one that is lost is then found by the sweep
	await writeNote(env, videoId, note);
	await send(env, videoId, note.jobId);
	return { queued: true };
}

/** After an encode, and before one that replaces a version without a veil. Never throws: an upload doesn't fail with this. */
export async function queueVeilAfter(env: VeilEnv, videoId: string, ctx?: ExecutionContextLike): Promise<void> {
	try {
		await queueVeil(env, videoId);
	} catch (error) {
		// With its note the sweep sends it again; without one somebody has to know
		logger.error('[Veil] Could not queue the fully blurred version', { videoId, error: String(error) });
		reportFailure(env, ctx, videoId, 'It could not be queued');
	}
}

/** apps/media begins: what to make. Null: nobody wants this job any more. */
export async function veilWork(env: VeilEnv, { videoId, jobId }: { videoId: string; jobId: string }): Promise<VeilWork | null> {
	const note = await readNote(env, videoId);
	if (note?.jobId !== jobId || !(await blurWomenOn(env))) return null;
	const missing = veilMissing(await repo(env).getObject(videoId));
	if (missing?.of !== note.of) return null;
	const { source, durationSeconds, audio } = missing;
	const { audio: _before, ...rest } = note;
	await writeNote(env, videoId, { ...rest, ...(audio ? { audio: { of: audio.of, trackIds: audio.tracks.map((t) => t.id) } } : {}) });
	return { rev: note.rev, source, durationSeconds, ...(audio ? { audio } : {}) };
}

function reportFailure(env: VeilEnv, ctx: ExecutionContextLike | undefined, videoId: string, error: string): void {
	reportNeedsAction('api-videos', env, ctx, {
		key: needsActionKey(videoId),
		source: 'processing',
		title: 'The fully blurred version of a video could not be made',
		message: 'Viewers see no picture for this video until it is made. It is tried again once a day, three times.',
		error,
		itemType: 'video',
		itemId: videoId,
		itemUrl: `/media/troubleshooting?video=${encodeURIComponent(videoId)}`,
		retry: { kind: 'service' as const, service: 'api-videos', path: VEIL_RETRY_PATH, body: { videoId } },
		retryLabel: 'Make it again',
	});
}

/** apps/media is done with a job, or gave it up. Throws when it can't be kept: it is then told again. */
export async function applyVeilReport(env: VeilEnv, report: VeilReport, ctx?: ExecutionContextLike, now = Date.now()): Promise<{ applied: boolean; why?: string }> {
	const { videoId } = report;
	const note = await readNote(env, videoId);
	if (note?.jobId !== report.jobId) {
		// Written after its place was taken, or after the video was deleted. The same report told twice: the record names it
		if (report.rev) await deleteUnnamed(env, videoId, report.rev);
		return { applied: false, why: 'stale job' };
	}
	if (report.type === 'failed') {
		const video = await repo(env).getObject(videoId);
		const missing = veilMissing(video);
		const wanted = missing?.of === note.of;
		if (!wanted || !(await blurWomenOn(env))) {
			await deleteRendition(env, videoId, 'priv', note.rev);
			// While the switch is off the note stays: the sweep asks again when it is on
			if (!wanted) await dropNote(env, videoId);
			return { applied: false, why: 'not wanted any more' };
		}
		const error = scrubMediaText(report.error, 300);
		logger.warn('[Veil] The fully blurred version was not made', { videoId, jobId: note.jobId, error, limit: !!report.limit });
		await deleteRendition(env, videoId, 'priv', note.rev);
		await writeNote(env, videoId, { ...note, failed: { at: now, ...(report.limit ? { limit: true } : {}) } });
		// Only its sound tracks are missing: there is a picture
		if (video?.womenBlur?.veil?.of === note.of) return { applied: false, why: 'failed' };
		if (report.limit) {
			reportNeedsAction('api-videos', env, ctx, {
				key: LIMIT_KEY,
				source: 'processing',
				title: "This month's money for blurring women is used up",
				message: 'New videos show no picture until their fully blurred version is made. They are tried again once a day.',
				itemType: 'blur_budget',
				itemId: 'limit',
			});
		} else reportFailure(env, ctx, videoId, error);
		return { applied: false, why: 'failed' };
	}
	let why: string | undefined;
	let replaced: RetiredR2Rendition | undefined;
	const saved = await repo(env).updateObject(videoId, (video) => {
		why = undefined;
		replaced = undefined;
		if (video.womenBlur?.veil?.rev === note.rev) {
			why = 'already there';
			return false;
		}
		const r2 = video.r2;
		if (!r2 || !video.womenBlur || video.csamTakedown || finished(video)?.rev !== note.of) {
			why = 'not wanted any more';
			return false;
		}
		// It has the sound of one that was taken away meanwhile
		if (report.audio && note.audio?.trackIds.some((id) => !audibleTracksOf(video as never, [id]).length)) {
			why = 'its sound tracks changed';
			return false;
		}
		const before = video.womenBlur.veil;
		if (before) {
			replaced = { rev: before.rev, access: before.access, deleteAfter: now + (MEDIA_MAX_EDGE_TTL_SECONDS + 3600) * 1000, blurred: true };
			(r2.retired ??= []).push(replaced);
		}
		// Without ids: they could not be added, and are not asked for again until there are others
		const audio = note.audio && { of: note.audio.of, ...(report.audio ? { trackIds: note.audio.trackIds } : {}) };
		video.womenBlur = { ...video.womenBlur, veil: { rev: note.rev, access: 'priv', of: note.of, ...(audio ? { audio } : {}) } };
		return true;
	}, { retryTransientWrites: true });
	if (!saved || (why && why !== 'already there')) {
		await deleteRendition(env, videoId, 'priv', note.rev);
		await dropNote(env, videoId);
		// Made anew where something is still missing
		if (saved) await queueVeilAfter(env, videoId, ctx);
		return { applied: false, why: why ?? 'video not found' };
	}
	// To the public folder when the video is public, and the one before goes after its time
	await followUpRenditions(env, saved);
	await dropNote(env, videoId);
	resolveNeedsAction(env, ctx, needsActionKey(videoId));
	resolveNeedsAction(env, ctx, LIMIT_KEY);
	// Its subscribers waited for a picture. What fails here comes by its own message
	await releaseNotice(env as never, videoId).catch((error) => logger.warn('[Veil] Subscribers not told yet', { videoId, error: String(error) }));
	// Sound tracks may have come while it was made
	await queueVeilAfter(env, videoId, ctx);
	return why ? { applied: false, why } : { applied: true };
}

/** Its Retry on the Errors page. */
export async function retryVeil(env: VeilEnv, videoId: string, ctx?: ExecutionContextLike): Promise<{ queued: boolean; why?: string }> {
	const result = await queueVeil(env, videoId, { force: true });
	if (result.why === 'nothing to make') resolveNeedsAction(env, ctx, needsActionKey(videoId));
	return result;
}

/** Every ten minutes: jobs without word are sent again, failed ones once a day. Nothing while the switch is off. */
export async function sweepVeils(env: VeilEnv, ctx?: ExecutionContextLike, now = Date.now()): Promise<{ sent: number; failed: number }> {
	const done = { sent: 0, failed: 0 };
	if (!env.global_settings || !env.TRANSCODE_QUEUE || !(await blurWomenOn(env))) return done;
	const due: string[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < SWEEP_PAGES; page++) {
		const listed = await env.global_settings.list({ prefix: NOTES, limit: 1000, ...(cursor ? { cursor } : {}) });
		for (const { key, uploaded } of listed.objects) {
			const videoId = key.slice(NOTES.length, -'.json'.length);
			if (isMediaVideoId(videoId) && uploaded.getTime() < now - VEIL_LOST_MS) due.push(videoId);
		}
		if (!listed.truncated) break;
		cursor = listed.cursor;
	}
	// From a random place on: none waits for good behind failed ones that are not due yet
	const from = Math.floor(Math.random() * due.length);
	for (const videoId of [...due.slice(from), ...due.slice(0, from)].slice(0, SWEEP_JOBS)) {
		try {
			const note = await readNote(env, videoId);
			const missing = veilMissing(await repo(env).getObject(videoId));
			if (!note || missing?.of !== note.of) {
				if (note) await deleteUnnamed(env, videoId, note.rev);
				await dropNote(env, videoId);
				if (missing) await queueVeil(env, videoId, { now });
			} else if (note.failed) {
				if (now - note.failed.at < VEIL_AGAIN_MS) continue;
				if (!note.failed.limit && (note.again ?? 0) >= MAX_AGAIN) {
					// From here on it is somebody's: the item on the Errors page stays, with its Retry
					await dropNote(env, videoId);
					continue;
				}
				await queueVeil(env, videoId, { force: true, again: (note.again ?? 0) + (note.failed.limit ? 0 : 1), now });
				done.sent++;
			} else if (note.sent >= MAX_SENT) {
				await applyVeilReport(env, { videoId, jobId: note.jobId, type: 'failed', error: 'No word from the media Worker' }, ctx, now);
				done.failed++;
			} else {
				await writeNote(env, videoId, { ...note, at: now, sent: note.sent + 1 });
				await send(env, videoId, note.jobId);
				done.sent++;
			}
		} catch (error) {
			logger.warn('[Veil] Could not look after a job', { videoId, error: String(error) });
		}
	}
	return done;
}

/** A folder that the record does not name. */
async function deleteUnnamed(env: VeilEnv, videoId: string, rev: string): Promise<void> {
	const video = await repo(env).getObject(videoId);
	if (!video || !blurRenditions(video).some((r) => r.rev === rev)) await deleteRendition(env, videoId, 'priv', rev);
}
