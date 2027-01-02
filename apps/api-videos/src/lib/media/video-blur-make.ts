/**
 * The version of a video with only the women blurred (`womenBlur.blurred`; docs/features/blur-women.md §Making the blurred version):
 * ordered once a check found women, made by apps/media (women-run.ts), put on the record by saveVideoCheck. Until it is there the
 * video plays as it is, also when it can't be made. Nothing of it happens while the `blurWomen` switch is off.
 *
 * Each video has one row (`video_blur`), written before anything is sent, so a job that is lost or failed is found again by
 * sweepVersions. The files always go to the private folder first, and r2-delivery.ts moves them to the public one.
 */
import {
	audibleTracksOf,
	blurRenditions,
	newMediaRev,
	ORIGINAL_AUDIO_TRACK_ID,
	packagedAudioTracks,
	scrubMediaText,
	womenPlacesKey,
	type WomenJobMessage,
	type WomenPlaces,
	type WomenReport,
	type WomenWork,
} from '@al-ummah/shared-types';
import { blurWomenOn } from '../blur-women';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { saveVideoCheck } from './blur-corrections';
import { deleteRendition, type MediaEnv, type MediaVideo } from './r2-delivery';
import { contentOf, isHeld } from './video-blur-answer';
import { blursAnybody, decidedPlaces, type VideoDecision } from './video-blur-people';

const HOUR_MS = 3600 * 1000;
/** Without word for this long a job is sent again. The same job: where it still goes on, that changes nothing */
export const LOST_MS = 2 * HOUR_MS;
/** One that failed, or found no money, is tried again after this */
export const AGAIN_MS = 24 * HOUR_MS;
/** Then it is given up. Waiting for money is no try */
export const MAX_TRIES = 4;
const AT_ONCE = 20;
const LIMIT = 'limit';

interface Row {
	videoId: string;
	source: string;
	jobId: string;
	rev: string;
	/** What the check found. Null: no woman, and a person decided otherwise */
	places: string | null;
	decidedJson: string | null;
	audioJson: string | null;
	tries: number;
	nextAt: number;
	error: string | null;
}
const ROW = 'video_id AS videoId, source, job_id AS jobId, rev, places, decided_json AS decidedJson, audio_json AS audioJson, tries, next_at AS nextAt, error';
const repo = (env: MediaEnv) => new R2Repository<MediaVideo>(env.videos);
const making = (env: MediaEnv, videoId: string, jobId: string) => env.SEARCH_DB!.prepare(`SELECT ${ROW} FROM video_blur WHERE video_id = ? AND job_id = ? AND state = 'making'`).bind(videoId, jobId).first<Row>();
const send = (env: MediaEnv, videoId: string, jobId: string) => env.TRANSCODE_QUEUE!.send({ kind: 'blur_women', videoId, jobId } satisfies WomenJobMessage);

/** The places with a person's decision put on them, a file of its own: the check's stay as they were found */
const decidedKey = (videoId: string, rev: string) => womenPlacesKey(videoId, `${rev}d`);

/** What the check found. Throws when its file is gone: a version without them would show a woman. */
async function foundPlaces(env: MediaEnv, key: string | null): Promise<WomenPlaces> {
	if (!key) return { tracks: [] };
	const file = await env.MEDIA_PRIVATE?.get(key);
	if (!file) throw new Error('The places of the check are gone');
	return (await new Response(file.body).json()) as WomenPlaces;
}

/** The newest encode that is finished: while another is made, the one before. */
export const finishedEncode = ({ r2 }: MediaVideo) => (r2?.status === 'ready' ? r2 : r2?.previous);

/** The separate sound tracks that play beside that encode. None: the original alone is the sound it has anyway. */
function tracksOf(video: MediaVideo): WomenWork['audio'] {
	const pkg = video.audioPackage;
	const tracks = pkg?.master && pkg.rev === finishedEncode(video)?.rev ? packagedAudioTracks(video) : [];
	return tracks.some((t) => t.id !== ORIGINAL_AUDIO_TRACK_ID) ? { of: pkg!.master!, tracks: tracks as NonNullable<WomenWork['audio']>['tracks'] } : undefined;
}

/**
 * Has the version made, of the places a check or a person gave. Without `places` with those of the last one: for new sound
 * tracks. What was under way before is no longer waited for. False: there is nothing to make it from. `check`: the one the
 * places come from, whose end is written together with the order, so that it can be told again when this throws. `decided`: what a person decided, or null for nothing any more; left out it stays as it was.
 */
export async function orderVersion(env: MediaEnv, videoId: string, places?: WomenPlaces, now = Date.now(), { check, decided }: { check?: { jobId: string; usedSeconds: number }; decided?: VideoDecision | null } = {}): Promise<boolean> {
	if (!env.SEARCH_DB || !env.TRANSCODE_QUEUE || !env.MEDIA_PRIVATE || !(await blurWomenOn(env))) return false;
	const video = await repo(env).getObject(videoId);
	if (!video || isHeld(video) || !finishedEncode(video)) return false;
	// Shown since, by a person: nobody would see it
	if (!places && video.womenBlur?.result === 'none') return false;
	const source = contentOf(video);
	const before = await env.SEARCH_DB.prepare('SELECT source, places, rev, decided_json AS decidedJson FROM video_blur WHERE video_id = ?').bind(videoId).first<{ source: string; places: string | null; rev: string | null; decidedJson: string | null }>();
	// A check's own id, so that it can be told again
	const [jobId, rev] = [check?.jobId ?? crypto.randomUUID(), newMediaRev()];
	const key = places ? womenPlacesKey(videoId, rev) : before?.source === source ? before.places : null;
	const decidedJson = decided === undefined ? (before?.source === source ? before.decidedJson : null) : decided && JSON.stringify(decided);
	if (!key && !decidedJson) return false;
	if (places && key) await env.MEDIA_PRIVATE.put(key, JSON.stringify(places), { httpMetadata: { contentType: 'application/json' } });
	// Before the message: one that is lost is then found by the sweep
	const row = await env.SEARCH_DB.prepare(
		`INSERT INTO video_blur (video_id, source, state, job_id, rev, places, tries, next_at, created_at, updated_at, decided_json) VALUES (?1, ?2, 'making', ?3, ?4, ?5, 1, ?6, ?7, ?7, ?10)
			ON CONFLICT (video_id) DO UPDATE SET source = ?2, state = 'making', job_id = ?3, rev = ?4, places = ?5, audio_json = NULL, decided_json = ?10, rank = 0, tries = 1, next_at = ?6, error = NULL, updated_at = ?7,
				used_seconds = used_seconds + ?8, checked_at = CASE WHEN ?9 IS NULL THEN checked_at ELSE ?7 END
			WHERE ?9 IS NULL OR (video_blur.job_id = ?9 AND video_blur.state = 'checking')`,
	).bind(videoId, source, jobId, rev, key, now + LOST_MS, now, Math.ceil(check?.usedSeconds ?? 0), check?.jobId ?? null, decidedJson).run();
	if (!row.meta.changes) {
		if (places && key) await env.MEDIA_PRIVATE.delete(key);
		return false;
	}
	try {
		if (before?.places && before.places !== key) await env.MEDIA_PRIVATE.delete(before.places);
		if (before?.rev) await env.MEDIA_PRIVATE.delete(decidedKey(videoId, before.rev));
		await send(env, videoId, jobId);
	} catch (error) {
		// It is ordered all the same
		logger.warn('[BlurWomen] An order is sent later', { videoId, jobId, error: String(error) });
		await env.SEARCH_DB.prepare('UPDATE video_blur SET next_at = ?3 WHERE video_id = ?1 AND job_id = ?2').bind(videoId, jobId, now).run().catch(() => undefined);
	}
	return true;
}

/** The check's places and the decision that its version was last ordered with. Null: it has none, or they are about another file. */
export async function placesOfVideo(env: MediaEnv, video: MediaVideo & { id: string }): Promise<{ found: WomenPlaces; decidedJson: string | null } | null> {
	const row = await env.SEARCH_DB!.prepare('SELECT places, decided_json AS decidedJson FROM video_blur WHERE video_id = ? AND source = ?').bind(video.id, contentOf(video)).first<{ places: string | null; decidedJson: string | null }>();
	return row && { found: await foundPlaces(env, row.places), decidedJson: row.decidedJson };
}

/**
 * After a person's decision, or its undo, was written to the record: has the version made that fits it, unless it is there or under way.
 * `waits`: it is being made. What everybody sees until then stays.
 */
export async function versionForDecision(env: MediaEnv, videoId: string, result: 'women' | 'none' | null | undefined, decided: VideoDecision | null, now = Date.now()): Promise<'done' | 'waits'> {
	const video = await repo(env).getObject(videoId);
	if (!video) return 'done';
	const row = await env.SEARCH_DB!.prepare('SELECT state, places, decided_json AS decidedJson FROM video_blur WHERE video_id = ? AND source = ?').bind(videoId, contentOf(video)).first<{ state: string; places: string | null; decidedJson: string | null }>();
	const making = row?.state === 'making';
	if (result !== 'women') {
		// Nobody is blurred any more: what is under way is not taken (applyVersionReport)
		if (making) await env.SEARCH_DB!.prepare("UPDATE video_blur SET state = 'done', job_id = NULL, rev = NULL, error = NULL, updated_at = ?2 WHERE video_id = ?1 AND state = 'making'").bind(videoId, now).run();
		return 'done';
	}
	const there = making || blurRenditions(video).length > 0;
	if ((decided ? JSON.stringify(decided) : null) === (row?.decidedJson ?? null) && (there || (!decided && !row?.places))) return making ? 'waits' : 'done';
	if (await orderVersion(env, videoId, undefined, now, { decided })) return 'waits';
	if (await blurWomenOn(env)) return 'done';
	throw new Error('The switch was turned off');
}

/** A person on the team waits for the check of this video: it is the next one. */
export async function checkFirst(env: MediaEnv, videoId: string, now = Date.now()): Promise<void> {
	const video = await repo(env).getObject(videoId);
	if (!video || isHeld(video) || !finishedEncode(video)) return;
	await env.SEARCH_DB!.prepare(
		`INSERT INTO video_blur (video_id, source, state, rank, created_at, updated_at) VALUES (?1, ?2, 'waiting', 1, ?3, ?3)
			ON CONFLICT (video_id) DO UPDATE SET rank = 1, updated_at = ?3, state = CASE WHEN state IN ('failed', 'long') THEN 'waiting' ELSE state END, tries = CASE WHEN state = 'checking' THEN tries ELSE 0 END,
				next_at = CASE WHEN state = 'checking' THEN next_at ELSE 0 END WHERE checked_at IS NULL AND rank = 0`,
	).bind(videoId, contentOf(video), now).run();
}

/** apps/media begins: what to make. Null: nobody wants this job any more, or nothing may be done now. */
export async function versionWork(env: MediaEnv, { videoId, jobId }: { videoId: string; jobId: string }, now = Date.now()): Promise<WomenWork | null> {
	const row = await making(env, videoId, jobId);
	const video = row && (await blurWomenOn(env)) ? await repo(env).getObject(videoId) : null;
	const from = video && finishedEncode(video);
	if (!row || !video || isHeld(video) || contentOf(video) !== row.source || !from?.result?.durationSeconds) return null;
	const audio = tracksOf(video);
	// It is asked before each start, so the job is not lost
	await env.SEARCH_DB!.prepare("UPDATE video_blur SET audio_json = ?3, next_at = MAX(next_at, ?4) WHERE video_id = ?1 AND job_id = ?2 AND state = 'making'").bind(videoId, jobId, audio ? JSON.stringify({ of: audio.of, trackIds: audio.tracks.map((t) => t.id) }) : null, now + LOST_MS).run();
	let { places } = row;
	if (row.decidedJson) {
		const decided = decidedPlaces(await foundPlaces(env, places), JSON.parse(row.decidedJson) as VideoDecision);
		places = decidedKey(videoId, row.rev);
		await env.MEDIA_PRIVATE!.put(places, JSON.stringify(decided), { httpMetadata: { contentType: 'application/json' } });
	}
	if (!places) return null;
	return { rev: row.rev, source: { rev: from.rev, access: from.access }, durationSeconds: from.result.durationSeconds, places, ...(audio ? { audio } : {}) };
}

/** apps/media is done with a job, or gave it up. Throws when it can't be kept: it is then told again. */
export async function applyVersionReport(env: MediaEnv, report: WomenReport, now = Date.now()): Promise<{ applied: boolean; why?: string }> {
	const { videoId, jobId } = report;
	const row = await making(env, videoId, jobId);
	if (!row) {
		// Written after its place was taken, or after the video was deleted. The same report told twice: the record names it
		if (report.type !== 'working' && report.rev) await deleteUnnamed(env, videoId, report.rev);
		return { applied: false, why: 'stale job' };
	}
	const end = (sql: string, ...values: unknown[]) => env.SEARCH_DB!.prepare(`UPDATE video_blur SET ${sql}, updated_at = ?3 WHERE video_id = ?1 AND job_id = ?2 AND state = 'making'`).bind(videoId, jobId, now, ...values).run();
	if (report.type === 'working') {
		// It was only sent again: that was no try, and nobody else is to begin it
		await end('next_at = ?4, tries = MAX(tries - 1, 1)', now + LOST_MS);
		return { applied: true };
	}
	if (report.type === 'failed') {
		await deleteUnnamed(env, videoId, row.rev);
		const error = scrubMediaText(report.error, 300);
		logger.warn('[BlurWomen] The blurred version was not made', { videoId, jobId, tries: row.tries, error, limit: !!report.limit });
		// The media Worker tried it twice: once more tomorrow, and then no more
		if (report.final || (!report.limit && row.tries + MAX_TRIES / 2 >= MAX_TRIES)) await end("state = 'failed', error = ?4", error);
		else await end('next_at = ?4, error = ?5, tries = tries + ?6', now + AGAIN_MS, report.limit ? LIMIT : error, report.limit ? -1 : MAX_TRIES / 2);
		return { applied: false, why: 'failed' };
	}
	const video = await repo(env).getObject(videoId);
	const of = video && finishedEncode(video)?.rev;
	const made = row.audioJson ? (JSON.parse(row.audioJson) as { of: string; trackIds: string[] }) : null;
	// It has the sound of one that was taken away meanwhile
	const muted = !!report.audio && !!made?.trackIds.some((id) => !audibleTracksOf(video as never, [id]).length);
	if (!video || !of || contentOf(video) !== row.source || muted) {
		await deleteUnnamed(env, videoId, row.rev);
		if (video && muted) await orderVersion(env, videoId, undefined, now);
		else await forgetVideoBlur(env, videoId, jobId);
		return { applied: false, why: muted ? 'its sound tracks changed' : 'not wanted any more' };
	}
	// Without ids: they could not be added, and are not asked for again until there are others
	const audio = made && { of: made.of, ...(report.audio ? { trackIds: made.trackIds } : {}) };
	const saved = await saveVideoCheck(env as never, videoId, { of, result: 'women', blurred: { rev: row.rev, access: 'priv', ...(audio ? { audio } : {}) } }, now, true);
	if (saved !== 'written') {
		await deleteUnnamed(env, videoId, row.rev);
		// In the trash or under a takedown: made again when that is over
		await end('next_at = ?4, tries = tries - 1', now + AGAIN_MS);
		return { applied: false, why: saved };
	}
	await end("state = 'done', error = NULL");
	await remakeForTracks(env, videoId);
	return { applied: true };
}

/** Separate sound tracks came that the blurred version has not: it is made once more with them, and plays as it is until then. Never throws. */
export async function remakeForTracks(env: MediaEnv, videoId: string): Promise<void> {
	try {
		const video = await repo(env).getObject(videoId);
		const audio = video && tracksOf(video);
		const [blurred] = video ? blurRenditions(video) : [];
		if (!audio || !blurred || blurred.audio?.of === audio.of) return;
		// One that is under way asks for the tracks itself, and looks again at its end; a check that is under way orders one
		if (await env.SEARCH_DB?.prepare("SELECT 1 AS x FROM video_blur WHERE video_id = ? AND state IN ('done', 'failed')").bind(videoId).first()) await orderVersion(env, videoId);
	} catch (error) {
		logger.warn('[BlurWomen] New sound tracks are not in the blurred version yet', { videoId, error: String(error) });
	}
}

/** Every ten minutes: jobs without word are sent again, failed ones after a day. Nothing while the switch is off. */
export async function sweepVersions(env: MediaEnv, now = Date.now()): Promise<{ sent: number; failed: number }> {
	const done = { sent: 0, failed: 0 };
	if (!env.SEARCH_DB || !env.TRANSCODE_QUEUE || !(await blurWomenOn(env))) return done;
	const { results } = await env.SEARCH_DB.prepare(`SELECT ${ROW} FROM video_blur WHERE state = 'making' AND next_at <= ? ORDER BY next_at LIMIT ${AT_ONCE}`).bind(now).all<Row>();
	for (const row of results ?? []) {
		try {
			const { videoId, jobId } = row;
			const video = await repo(env).getObject(videoId);
			if (!video || contentOf(video) !== row.source) {
				await forgetVideoBlur(env, videoId, jobId);
				continue;
			}
			const held = isHeld(video);
			// The last time it is only sent: where it is still under way, that is answered (`working`)
			const over = !held && row.tries > MAX_TRIES;
			// By whoever is first: another run may be at it
			const mine = await env.SEARCH_DB.prepare(
				"UPDATE video_blur SET state = ?4, tries = tries + ?5, next_at = ?6, error = COALESCE(error, ?7), updated_at = ?8 WHERE video_id = ?1 AND job_id = ?2 AND state = 'making' AND next_at = ?3",
			).bind(videoId, jobId, row.nextAt, over ? 'failed' : 'making', held || over ? 0 : 1, now + (held ? AGAIN_MS : LOST_MS), over ? 'no word from the media Worker' : null, now).run();
			if (!mine.meta.changes || held) continue;
			if (over) {
				await deleteUnnamed(env, videoId, row.rev);
				done.failed++;
				continue;
			}
			await send(env, videoId, jobId);
			done.sent++;
		} catch (error) {
			logger.warn('[BlurWomen] Could not look after a job', { videoId: row.videoId, error: String(error) });
		}
	}
	return done;
}

/** The video is gone or has another file. `jobId`: only if it is still about this one. */
export async function forgetVideoBlur(env: MediaEnv, videoId: string, jobId: string | null = null): Promise<void> {
	const row = await env.SEARCH_DB!.prepare('DELETE FROM video_blur WHERE video_id = ?1 AND (?2 IS NULL OR job_id = ?2) RETURNING places, rev').bind(videoId, jobId).first<{ places: string | null; rev: string | null }>();
	if (row?.places) await env.MEDIA_PRIVATE?.delete(row.places);
	if (row?.rev) await env.MEDIA_PRIVATE?.delete(decidedKey(videoId, row.rev));
}

/** A folder that the record names nowhere: neither as a blurred version nor as an encode, whatever a row or a report says. */
async function deleteUnnamed(env: MediaEnv, videoId: string, rev: string): Promise<void> {
	const video = await repo(env).getObject(videoId);
	const r2 = video?.r2;
	const named = [...(video ? blurRenditions(video) : []), r2, r2?.previous, ...(r2?.retired ?? [])];
	if (!named.some((r) => r?.rev === rev)) await deleteRendition(env, videoId, 'priv', rev);
}
