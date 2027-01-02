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
import { decidedPlaces, NOTHING, printOf, type VideoDecision } from './video-blur-people';

const HOUR_MS = 3600 * 1000;
/** Without word for this long a job is sent again. The same job: where it still goes on, that changes nothing */
export const LOST_MS = 2 * HOUR_MS;
/** One that failed, or found no money, is tried again after this */
export const AGAIN_MS = 24 * HOUR_MS;
/** Then it is given up. Waiting for money is no try */
export const MAX_TRIES = 4;
const AT_ONCE = 20;
const LIMIT = 'limit';
/** More tries than any check has */
const GIVEN_UP = 99;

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
const send = (env: MediaEnv, videoId: string, jobId: string, stop?: true) => env.TRANSCODE_QUEUE!.send({ kind: 'blur_women', videoId, jobId, ...(stop ? { stop } : {}) } satisfies WomenJobMessage);

/** The places with a person's decision put on them, a file of its own while the version is made: the check's stay as they were found */
const decidedKey = (videoId: string, rev: string) => womenPlacesKey(videoId, `${rev}d`);
const dropDecided = async (env: MediaEnv, videoId: string, rev: string | null | undefined) => void (rev && (await env.MEDIA_PRIVATE?.delete(decidedKey(videoId, rev))));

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

interface OrderOptions {
	check?: { jobId: string; usedSeconds: number };
	decided?: VideoDecision | null;
	source?: string;
	from?: 'failed';
}
/** So often it begins again when somebody else was faster */
const ROUNDS = 5;

/**
 * Has the version made, of the places a check or a person gave. Without `places` with those of the last one: for new sound
 * tracks. What was under way before is no longer waited for. False: there is nothing to make it from. `check`: the one the
 * places come from, whose end is written together with the order, so that it can be told again when this throws. `decided`: what a person decided, or null for nothing any more; left out it stays as it was. Nothing is
 * made when nobody would be blurred in it, or when the video has other content than `source` by now. `from`: only while its row says this; two who ask at once order one.
 */
export async function orderVersion(env: MediaEnv, videoId: string, places?: WomenPlaces, now = Date.now(), { check, decided, source: wanted, from }: OrderOptions = {}): Promise<boolean> {
	if (!env.SEARCH_DB || !env.TRANSCODE_QUEUE || !env.MEDIA_PRIVATE || !(await blurWomenOn(env))) return false;
	for (let round = 0; round < ROUNDS; round++) {
		const done = await orderOnce(env, videoId, places, now, { check, decided, source: wanted, from });
		if (done !== 'again') return done;
	}
	throw new Error('The video is being decided about: try again');
}

/** Again: the row changed since it was read, maybe with a newer decision, which this order would have taken back. */
async function orderOnce(env: MediaEnv, videoId: string, places: WomenPlaces | undefined, now: number, { check, decided, source: wanted, from }: OrderOptions): Promise<boolean | 'again'> {
	const db = env.SEARCH_DB!;
	const files = env.MEDIA_PRIVATE!;
	// The row first: what the record says is then never older
	const before = await db.prepare('SELECT source, state, job_id AS jobId, places, rev, decided_json AS decidedJson FROM video_blur WHERE video_id = ?').bind(videoId).first<{ source: string; state: string; jobId: string | null; places: string | null; rev: string | null; decidedJson: string | null }>();
	if (from && before?.state !== from) return false;
	if (check && (before?.jobId !== check.jobId || before.state !== 'checking')) return false;
	const video = await repo(env).getObject(videoId);
	if (!video || isHeld(video) || !finishedEncode(video)) return false;
	const source = contentOf(video);
	if (wanted !== undefined && wanted !== source) return false;
	// A check's own id, so that it can be told again
	const [jobId, rev] = [check?.jobId ?? crypto.randomUUID(), newMediaRev()];
	const key = places ? womenPlacesKey(videoId, rev) : before?.source === source ? before.places : null;
	const decidedJson = decided === undefined ? (before?.source === source ? before.decidedJson : null) : decided && JSON.stringify(decided);
	// Shown since, by a person, and nothing was decided after that: nobody would see it
	if ((!key && !decidedJson) || (!places && !decidedJson && video.womenBlur?.result === 'none')) return false;
	const print = await printOf(decidedPlaces(places ?? (await foundPlaces(env, key)), decidedJson ? (JSON.parse(decidedJson) as VideoDecision) : NOTHING));
	if (!print) return false;
	if (places && key) await files.put(key, JSON.stringify(places), { httpMetadata: { contentType: 'application/json' } });
	// Before the message: one that is lost is then found by the sweep
	const row = await db.prepare(
		`INSERT INTO video_blur (video_id, source, state, job_id, rev, places, tries, next_at, created_at, updated_at, decided_json, print) VALUES (?1, ?2, 'making', ?3, ?4, ?5, 1, ?6, ?7, ?7, ?10, ?11)
			ON CONFLICT (video_id) DO UPDATE SET source = ?2, state = 'making', job_id = ?3, rev = ?4, places = ?5, audio_json = NULL, decided_json = ?10, print = ?11, rank = 0, tries = 1, next_at = ?6, error = NULL, updated_at = ?7,
				used_seconds = used_seconds + ?8, checked_at = CASE WHEN ?9 IS NULL THEN checked_at ELSE ?7 END
			WHERE ?12 AND video_blur.source = ?13 AND video_blur.state = ?14 AND video_blur.job_id IS ?15 AND video_blur.places IS ?16 AND video_blur.decided_json IS ?17`,
	).bind(videoId, source, jobId, rev, key, now + LOST_MS, now, Math.ceil(check?.usedSeconds ?? 0), check?.jobId ?? null, decidedJson, print,
		before ? 1 : 0, before?.source ?? null, before?.state ?? null, before?.jobId ?? null, before?.places ?? null, before?.decidedJson ?? null).run();
	if (!row.meta.changes) {
		if (places && key) await files.delete(key);
		return 'again';
	}
	try {
		if (before?.places && before.places !== key) await files.delete(before.places);
		await dropDecided(env, videoId, before?.rev);
		await send(env, videoId, jobId);
	} catch (error) {
		// It is ordered all the same
		logger.warn('[BlurWomen] An order is sent later', { videoId, jobId, error: String(error) });
		await db.prepare('UPDATE video_blur SET next_at = ?3 WHERE video_id = ?1 AND job_id = ?2').bind(videoId, jobId, now).run().catch(() => undefined);
	}
	return true;
}

/** The check's places, and whether the version that was ordered last was given up. Null: it has none, or they are about another file. */
export async function placesOfVideo(env: MediaEnv, video: MediaVideo & { id: string }): Promise<{ found: WomenPlaces; failed: boolean } | null> {
	const row = await env.SEARCH_DB!.prepare('SELECT places, state FROM video_blur WHERE video_id = ? AND source = ?').bind(video.id, contentOf(video)).first<{ places: string | null; state: string }>();
	return row && { found: await foundPlaces(env, row.places), failed: row.state === 'failed' };
}

/** What `video_blur` says of the version that is there or under way */
interface Made {
	state: string;
	places: string | null;
	jobId: string | null;
	rev: string | null;
	print: string | null;
	madeRev: string | null;
	madePrint: string | null;
	checkedAt: number | null;
}

/** Nothing is to be made any more: what is under way is not taken (applyVersionReport) and is stopped, as it is paid for. `rev`: the version that plays. False: the row changed since it was read. */
async function endMaking(env: MediaEnv, videoId: string, source: string, row: Made, rev: string | null, decided: VideoDecision | null, now: number): Promise<boolean> {
	// A check that is under way, or waits, goes on
	const over = "(state = 'making' OR (state = 'failed' AND checked_at IS NOT NULL))";
	// Ordered, or made, of marks alone after its check was given up: the queue says so again, without another check
	const unchecked = "(?5 IS NULL AND state IN ('making', 'done') AND checked_at IS NULL)";
	const ended = await env.SEARCH_DB!.prepare(
		`UPDATE video_blur SET decided_json = ?4, rev = CASE WHEN state <> 'checking' THEN ?5 ELSE rev END, error = CASE WHEN ${over} THEN NULL ELSE error END, job_id = CASE WHEN state = 'making' THEN NULL ELSE job_id END,
			tries = CASE WHEN ${unchecked} THEN ${GIVEN_UP} ELSE tries END, next_at = CASE WHEN ${unchecked} THEN 0 ELSE next_at END,
			state = CASE WHEN ${unchecked} THEN 'waiting' WHEN ${over} THEN 'done' ELSE state END, updated_at = ?6 WHERE video_id = ?1 AND source = ?2 AND job_id IS ?3 AND state = ?7`,
	).bind(videoId, source, row.jobId, decided && JSON.stringify(decided), rev, now, row.state).run();
	if (!ended.meta.changes) return false;
	if (row.state !== 'making') return true;
	await dropDecided(env, videoId, row.rev);
	await send(env, videoId, row.jobId!, true).catch((error: unknown) => logger.warn('[BlurWomen] A job that nobody wants goes on', { videoId, jobId: row.jobId, error: String(error) }));
	return true;
}

interface How {
	byPerson?: boolean;
	alone?: boolean;
}

/**
 * After a person's decision, or its undo: has the version made that fits it, unless it is the one that plays, or is under way.
 * `waits`: it is being made. What everybody sees until then stays. `moot`: the video has other content than `source`, or is gone.
 * `later`: its check is not at its end, and only that knows where the women are. It makes the version of this decision itself. `byPerson`: somebody
 * just decided, so a check that is needed again is ordered. What is only tried again never orders one, as each is paid for. `alone`: that check was
 * given up too, so it is done without one.
 */
export async function versionForDecision(env: MediaEnv, videoId: string, source: string, result: 'women' | 'none' | null | undefined, decided: VideoDecision | null, now = Date.now(), how: How = {}): Promise<'done' | 'waits' | 'moot' | 'later'> {
	for (let round = 0; round < ROUNDS; round++) {
		const end = await versionOnce(env, videoId, source, result, decided, now, how);
		if (end !== 'again') return end;
	}
	throw new Error('The video is being decided about: try again');
}

async function versionOnce(env: MediaEnv, videoId: string, source: string, result: 'women' | 'none' | null | undefined, decided: VideoDecision | null, now: number, { byPerson, alone }: How): Promise<'done' | 'waits' | 'moot' | 'later' | 'again'> {
	const video = await repo(env).getObject(videoId);
	if (!video || contentOf(video) !== source) return 'moot';
	const row = await env.SEARCH_DB!.prepare('SELECT state, places, job_id AS jobId, rev, print, made_rev AS madeRev, made_print AS madePrint, checked_at AS checkedAt FROM video_blur WHERE video_id = ? AND source = ?').bind(videoId, source).first<Made>();
	if (result !== 'women') {
		return !row || (await endMaking(env, videoId, source, row, null, null, now)) ? 'done' : 'again';
	}
	if (row?.state === 'checking' || (row?.state === 'waiting' && !row.places)) return 'later';
	// Its check found women and came to no end, so nobody knows where they are: only a version that is there already may stay. One that was made of marks alone (checkGivenUp) needs no check
	if (video.womenBlur?.result === 'women' && !alone && !row?.places && !row?.checkedAt && !row?.madePrint && (decided || !video.womenBlur.blurred)) {
		if (byPerson) await checkFirst(env, videoId, now);
		return 'later';
	}
	if (!decided && !row?.places) return 'done';
	const print = await printOf(decidedPlaces(await foundPlaces(env, row?.places ?? null), decided ?? NOTHING));
	if (!print) return 'done';
	if (row?.state === 'making' && row.print === print) return 'waits';
	if (row?.madePrint === print && row.madeRev === video.womenBlur?.blurred?.rev) {
		if (!(await endMaking(env, videoId, source, row, row.madeRev, decided, now))) return 'again';
		await remakeForTracks(env, videoId);
		return 'done';
	}
	if (await orderVersion(env, videoId, undefined, now, { decided, source })) return 'waits';
	const after = await repo(env).getObject(videoId);
	if (!after || contentOf(after) !== source) return 'moot';
	throw new Error('The version can not be ordered now');
}

/** The version that plays, where it was made of marks alone: no check ever said where anybody is. */
export async function versionOfMarks(env: MediaEnv, videoId: string, source: string): Promise<string | null> {
	const row = await env.SEARCH_DB!.prepare('SELECT made_rev AS rev FROM video_blur WHERE video_id = ? AND source = ? AND places IS NULL AND checked_at IS NULL AND decided_json IS NOT NULL').bind(videoId, source).first<{ rev: string | null }>();
	return row?.rev ?? null;
}

/** The version that plays is made of just these marks. */
export async function playsAlready(env: MediaEnv, videoId: string, decided: VideoDecision): Promise<boolean> {
	const row = await env.SEARCH_DB!.prepare('SELECT rev, made_rev AS madeRev, made_print AS madePrint FROM video_blur WHERE video_id = ? AND places IS NULL').bind(videoId).first<{ rev: string | null; madeRev: string | null; madePrint: string | null }>();
	const plays = (await repo(env).getObject(videoId))?.womenBlur?.blurred?.rev;
	return !!plays && row?.rev === plays && row.madeRev === plays && row.madePrint === (await printOf(decidedPlaces({ tracks: [] }, decided)));
}

/** The check of this content was given up, so that somebody may decide without it: it failed, or the video is too long for the limit. Null: it waits, or is at its end. */
export async function checkGivenUp(env: MediaEnv, video: MediaVideo & { id: string }): Promise<'failed' | 'long' | null> {
	const row = await env.SEARCH_DB!.prepare("SELECT state FROM video_blur WHERE video_id = ? AND source = ? AND checked_at IS NULL AND state NOT IN ('waiting', 'checking')").bind(video.id, contentOf(video)).first<{ state: string }>();
	// A version of marks alone is made, or failed
	if (!row) return null;
	return row.state === 'long' ? 'long' : 'failed';
}

/** A person on the team waits for the check of this video: it is the next one. What was known of another file does not count. */
export async function checkFirst(env: MediaEnv, videoId: string, now = Date.now()): Promise<void> {
	const video = await repo(env).getObject(videoId);
	if (!video || isHeld(video) || !finishedEncode(video)) return;
	await env.SEARCH_DB!.prepare(
		`INSERT INTO video_blur (video_id, source, state, rank, created_at, updated_at) VALUES (?1, ?2, 'waiting', 1, ?3, ?3)
			ON CONFLICT (video_id) DO UPDATE SET rank = 1, updated_at = ?3, state = CASE WHEN state = 'checking' THEN state ELSE 'waiting' END, tries = CASE WHEN state = 'checking' OR (state = 'waiting' AND source = ?2) THEN tries ELSE 0 END,
				next_at = CASE WHEN state = 'checking' THEN next_at ELSE 0 END
			WHERE source <> ?2 OR (checked_at IS NULL AND (rank = 0 OR state IN ('failed', 'long')))`,
	).bind(videoId, contentOf(video), now).run();
}

/** While it is made, now and then: a `stop` that was lost would else be paid to the end. In the trash or while the switch is off it is not wanted either. */
export async function versionWanted(env: MediaEnv, { videoId, jobId }: { videoId: string; jobId: string }): Promise<boolean> {
	const row = (await blurWomenOn(env)) ? await making(env, videoId, jobId) : null;
	const video = row && (await repo(env).getObject(videoId));
	return !!video && !isHeld(video) && contentOf(video) === row!.source;
}

/** What the check found, kept though nobody is blurred now: an undo has the version made of it. */
export async function keepPlaces(env: MediaEnv, videoId: string, jobId: string, places: WomenPlaces): Promise<void> {
	const key = womenPlacesKey(videoId, newMediaRev());
	await env.MEDIA_PRIVATE!.put(key, JSON.stringify(places), { httpMetadata: { contentType: 'application/json' } });
	const before = await env.SEARCH_DB!.prepare("SELECT places FROM video_blur WHERE video_id = ? AND job_id = ? AND state = 'checking'").bind(videoId, jobId).first<{ places: string | null }>();
	const kept = before && (await env.SEARCH_DB!.prepare("UPDATE video_blur SET places = ?3 WHERE video_id = ?1 AND job_id = ?2 AND state = 'checking' AND places IS ?4").bind(videoId, jobId, key, before.places).run()).meta.changes;
	const old = kept ? before!.places : key;
	if (old) await env.MEDIA_PRIVATE!.delete(old);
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
		// Given up while this was written
		if (!(await making(env, videoId, jobId))) return dropDecided(env, videoId, row.rev).then(() => null);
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
	const video = await repo(env).getObject(videoId);
	if (report.type === 'failed') {
		await deleteUnnamed(env, videoId, row.rev);
		// It stopped for another file, which begins at once
		if (!video || contentOf(video) !== row.source) return forgetVideoBlur(env, videoId, jobId).then(() => ({ applied: false, why: 'not wanted any more' }));
		const error = scrubMediaText(report.error, 300);
		logger.warn('[BlurWomen] The blurred version was not made', { videoId, jobId, tries: row.tries, error, limit: !!report.limit });
		// The media Worker tried it twice: once more tomorrow, and then no more
		if (report.final || (!report.limit && row.tries + MAX_TRIES / 2 >= MAX_TRIES)) {
			await end("state = 'failed', error = ?4", error);
			await dropDecided(env, videoId, row.rev);
		}
		else await end('next_at = ?4, error = ?5, tries = tries + ?6', now + AGAIN_MS, report.limit ? LIMIT : error, report.limit ? -1 : MAX_TRIES / 2);
		return { applied: false, why: 'failed' };
	}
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
	const saved = await saveVideoCheck(env as never, videoId, { of, result: 'women', blurred: { rev: row.rev, access: 'priv', ...(audio ? { audio } : {}) } }, now, { made: jobId });
	if (saved !== 'written') {
		await deleteUnnamed(env, videoId, row.rev);
		// In the trash or under a takedown: made again when that is over
		await end('next_at = ?4, tries = tries - 1', now + AGAIN_MS);
		return { applied: false, why: saved };
	}
	await end("state = 'done', error = NULL, made_rev = rev, made_print = print");
	await dropDecided(env, videoId, row.rev);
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
				await dropDecided(env, videoId, row.rev);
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
	await dropDecided(env, videoId, row?.rev);
}

/** A folder that the record names nowhere: neither as a blurred version nor as an encode, whatever a row or a report says. */
async function deleteUnnamed(env: MediaEnv, videoId: string, rev: string): Promise<void> {
	const video = await repo(env).getObject(videoId);
	const r2 = video?.r2;
	const named = [...(video ? blurRenditions(video) : []), r2, r2?.previous, ...(r2?.retired ?? [])];
	if (!named.some((r) => r?.rev === rev)) await deleteRendition(env, videoId, 'priv', rev);
}
