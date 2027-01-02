/**
 * Which video is checked for women next, and what becomes of the answer (docs/features/blur-women.md §The queue of checks). The looking
 * is done by apps/blur-check, one video at a time, which asks here.
 *
 * Nobody fills the queue: every public video whose encode is ready waits, until its row in `video_blur` says otherwise. First what somebody
 * of the team waits for, then new videos, the newest first, then the others, the most watched first. A video plays as it
 * is while it waits, and when its check fails.
 */
import { scrubMediaText, WOMEN_MARGIN_SECONDS, WOMEN_TOO_LONG, womenMaxSeconds, type WomenPlaces } from '@al-ummah/shared-types';
import { blurWomenOn } from '../blur-women';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { decidedAbout, saveVideoCheck } from './blur-corrections';
import type { MediaEnv, MediaVideo } from './r2-delivery';
import { isUnderTakedown } from '../privacy/erase-targets';
import { contentOf, isHeld } from './video-blur-answer';
import { finishedEncode, keepPlaces, orderVersion, playsAlready, remakeForTracks } from './video-blur-make';
import { blursAnybody, decidedPlaces, NOTHING } from './video-blur-people';

const DAY_MS = 24 * 3600 * 1000;
/** A video is new for so long after it came out */
export const NEW_DAYS = 7;
/** Without an answer for this long a check is lost. Longer than any may take */
export const CHECK_LOST_MS = 14 * 3600 * 1000;
/** Each may cost as much as the first */
export const CHECK_TRIES = 2;
const AT_ONCE = 50;
/** `error` of a `long` video whose length would have fitted: its check ran out of its time, and was paid for */
const RAN_OUT = 'its check ran out of its time';

export type CheckAnswer = { result: 'women'; places: WomenPlaces } | { result: 'none' } | { result: 'failed'; reason: string } | { result: 'long' } | { result: 'dropped' };
interface Next {
	videoId: string;
	job: string;
	seconds: number;
	state: string | null;
	source: string | null;
	jobId: string | null;
	tries: number | null;
	places: string | null;
}

const repo = (env: MediaEnv) => new R2Repository<MediaVideo>(env.videos);
/** `?1` now, `?2` from when on a video is new. `+`: nearly all are ready, so that index is the wrong one to begin with */
export const WAITING = `FROM media_jobs m JOIN search_videos s ON s.id = m.video_id LEFT JOIN video_blur b ON b.video_id = m.video_id
	WHERE +m.status = 'ready' AND m.duration_seconds > 0 AND (s.visible = 1 OR b.rank > 0)
		AND (b.video_id IS NULL OR (b.state IN ('waiting', 'checking') AND b.next_at <= ?1) OR (b.state IN ('done', 'failed', 'long') AND b.encode_job IS NOT m.job_id))`;

/** In this order, each asked only when the one before gave none. What the team waits for and what is new has an index (`idx_video_blur_rank`, `idx_search_videos_created`) */
export const FIRST = ['b.rank > 0 AND ?2 IS NOT NULL ORDER BY b.rank DESC, b.created_at', 's.created_at >= ?2 ORDER BY s.created_at DESC', '?2 IS NOT NULL ORDER BY s.views DESC'].map((which) =>
	`SELECT m.video_id AS videoId, m.job_id AS job, m.duration_seconds AS seconds, b.state, b.source, b.job_id AS jobId, b.tries, b.places ${WAITING} AND ${which}, m.video_id LIMIT ${AT_ONCE}`);

/** The next video, for this caller alone until its answer comes or CHECK_LOST_MS are over. One longer than `maxSeconds` is not checked. Null: none waits. */
export async function nextVideo(env: MediaEnv, maxSeconds: number, now = Date.now()): Promise<{ videoId: string; jobId: string; seconds: number; makeSeconds: number } | null> {
	const db = env.SEARCH_DB;
	if (!db || !(await blurWomenOn(env))) return null;
	for (const sql of FIRST) {
		const { results } = await db.prepare(sql).bind(now, now - NEW_DAYS * DAY_MS).all<Next>();
		for (const one of results ?? []) {
			const video = await repo(env).getObject(one.videoId);
			const source = video && contentOf(video);
			const same = !!source && source === one.source;
			const row = { source: source ?? one.source ?? '', job: one.job, seconds: Math.ceil(one.seconds), jobId: null as string | null, tries: same ? (one.tries ?? 0) : 0, nextAt: 0, error: null as string | null };
			const put = (state: string, over: Partial<typeof row> = {}) => keep(env, one, state, { ...row, ...over }, now);
			if (!video || isHeld(video) || !finishedEncode(video)) await put('waiting', { nextAt: now + DAY_MS });
			// Another encode of what was looked at already
			else if (same && (one.state === 'done' || one.state === 'failed' || one.state === 'long')) await db.prepare('UPDATE video_blur SET encode_job = ?2, rank = 0 WHERE video_id = ?1').bind(one.videoId, one.job).run();
			else if (one.seconds > maxSeconds) await put('long');
			else if (row.tries >= CHECK_TRIES) await put('failed', { error: 'its checks came to no answer' });
			else {
				const jobId = crypto.randomUUID();
				// Somebody else may be faster
				if (!(await put('checking', { jobId, tries: row.tries + 1, nextAt: now + CHECK_LOST_MS }))) continue;
				return { videoId: one.videoId, jobId, seconds: row.seconds, makeSeconds: womenMaxSeconds(one.seconds) + WOMEN_MARGIN_SECONDS };
			}
		}
	}
	return null;
}

/** Another content begins again: what was decided and found belongs to the one before. */
async function keep(env: MediaEnv, { videoId, jobId: was, source: before, places }: Next, state: string, row: { source: string; job: string; seconds: number; jobId: string | null; tries: number; nextAt: number; error: string | null }, now: number): Promise<boolean> {
	const done = await env.SEARCH_DB!.prepare(
		`INSERT INTO video_blur (video_id, source, encode_job, state, job_id, tries, next_at, error, seconds, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)
			ON CONFLICT (video_id) DO UPDATE SET source = ?2, encode_job = ?3, state = ?4, job_id = ?5, tries = ?6, next_at = ?7, error = ?8, seconds = ?9, updated_at = ?10, rank = CASE WHEN ?4 IN ('failed', 'long') THEN 0 ELSE rank END,
				print = CASE WHEN source = ?2 THEN print END, made_rev = CASE WHEN source = ?2 THEN made_rev END, made_print = CASE WHEN source = ?2 THEN made_print END,
				decided_json = CASE WHEN source = ?2 THEN decided_json END, checked_at = CASE WHEN source = ?2 THEN checked_at END,
				rev = CASE WHEN source = ?2 THEN rev END, places = CASE WHEN source = ?2 THEN places END
			WHERE video_blur.job_id IS ?11`,
	).bind(videoId, row.source, row.job, state, row.jobId, row.tries, row.nextAt, row.error, row.seconds, now, was).run();
	if (done.meta.changes && places && before !== row.source) await env.MEDIA_PRIVATE?.delete(places);
	return !!done.meta.changes;
}

const claimed = (env: MediaEnv, jobId: string) => env.SEARCH_DB!.prepare("SELECT video_id AS videoId, source, tries FROM video_blur WHERE job_id = ? AND state = 'checking'").bind(jobId).first<{ videoId: string; source: string; tries: number }>();

/** The video of this check, while it is still to be looked at: not deleted, replaced or taken down meanwhile, and the switch is on. */
async function toCheck(env: MediaEnv, jobId: string) {
	const row = (await blurWomenOn(env)) ? await claimed(env, jobId) : null;
	const video = row && (await repo(env).getObject(row.videoId));
	const encode = video && !isHeld(video) && contentOf(video) === row!.source ? finishedEncode(video) : undefined;
	if (!encode?.result || (await isUnderTakedown(env.SEARCH_DB!, [{ kind: 'video', id: row!.videoId }]))) return null;
	return { videoId: row!.videoId, encode, rungs: encode.result.rungs };
}

/** Asked before a check is paid for (`file`: its file is there too), and while it runs. */
export async function stillWanted(env: MediaEnv, jobId: string, file: boolean): Promise<boolean> {
	if (!file) return !!(await toCheck(env, jobId));
	const there = await videoToCheck(env, jobId);
	await there?.body.cancel();
	return !!there;
}

/** The pictures of the video that is checked, as one file without its sound: the smallest size that is enough. Null: not wanted any more. */
export async function videoToCheck(env: MediaEnv, jobId: string): Promise<{ body: ReadableStream; size?: number } | null> {
	const one = await toCheck(env, jobId);
	const bucket = one && (one.encode.access === 'pub' ? env.MEDIA : env.MEDIA_PRIVATE);
	if (!one || !bucket) return null;
	const short = (r: { width: number; height: number }) => Math.min(r.width, r.height);
	const sizes = [...one.rungs].sort((a, b) => short(a) - short(b));
	const size = sizes.find((r) => short(r) >= CHECKED_LINES) ?? sizes.at(-1);
	const folder = `${one.encode.access}/${one.videoId}/${one.encode.rev}/${size?.name}/`;
	const whole = await bucket.get(`${folder}stream.mp4`);
	if (whole) return { body: whole.body, size: whole.size };
	// Older encodes: a beginning and many parts, which are one file when they follow each other
	const names: string[] = [];
	for (let cursor: string | undefined, more = true; more; ) {
		const page = await bucket.list({ prefix: folder, cursor });
		names.push(...page.objects.map((o) => o.key));
		more = page.truncated;
		cursor = page.truncated ? page.cursor : undefined;
	}
	const files = [...names.filter((k) => /\/init[^/]*\.mp4$/.test(k)).slice(0, 1), ...names.filter((k) => k.endsWith('.m4s')).sort()];
	if (files.length < 2) return null;
	let at = 0;
	return {
		body: new ReadableStream({
			async pull(to) {
				if (at === files.length) return to.close();
				const part = await bucket.get(files[at++]!);
				if (!part) return to.error(new Error('a part of the video is gone'));
				to.enqueue(new Uint8Array(await part.arrayBuffer()));
			},
		}),
	};
}
/** What the check was counted with had about 480 lines */
const CHECKED_LINES = 480;

/**
 * The answer. `making`: its blurred version is ordered, and what was kept of the money for it is used. Throws when it can't be kept:
 * it is then told again. `usedSeconds`: how long the container ran.
 */
export async function saveCheck(env: MediaEnv, jobId: string, answer: CheckAnswer, usedSeconds: number, now = Date.now()): Promise<{ saved: boolean; making: boolean }> {
	const row = await claimed(env, jobId);
	if (!row) {
		// Told again, as the reply was lost: the order has the id of its check
		const ordered = await env.SEARCH_DB!.prepare("SELECT 1 AS x FROM video_blur WHERE job_id = ? AND state = 'making'").bind(jobId).first();
		return { saved: false, making: !!ordered };
	}
	const { videoId } = row;
	const end = (state: string, { error = null, nextAt = 0, tries = row.tries, checked = false }: { error?: string | null; nextAt?: number; tries?: number; checked?: boolean } = {}) =>
		env.SEARCH_DB!.prepare(
			"UPDATE video_blur SET state = ?3, rank = CASE WHEN ?3 = 'waiting' THEN rank ELSE 0 END, error = ?4, next_at = ?5, tries = ?6, used_seconds = used_seconds + ?7, checked_at = COALESCE(?8, checked_at), updated_at = ?9 WHERE video_id = ?1 AND job_id = ?2 AND state = 'checking'",
		).bind(videoId, jobId, state, error, nextAt, tries, Math.ceil(usedSeconds), checked ? now : null, now).run();
	if (answer.result === 'long') return await end('long', { error: RAN_OUT }), { saved: true, making: false };
	if (answer.result === 'failed') {
		const error = scrubMediaText(answer.reason, 300);
		logger.warn('[BlurWomen] A video was not checked', { videoId, tries: row.tries, error });
		await end(row.tries >= CHECK_TRIES ? 'failed' : 'waiting', { error, nextAt: now + DAY_MS });
		return { saved: true, making: false };
	}
	const video = await repo(env).getObject(videoId);
	const of = video && finishedEncode(video)?.rev;
	// Off, in the trash, or taken down: it is looked at again in a day. That was a try, as it was paid for. Another file begins again at once
	const later = async () => (await end('waiting', { nextAt: video && contentOf(video) !== row.source ? now : now + DAY_MS }), { saved: false, making: false });
	if (answer.result === 'dropped' || !video || !of || contentOf(video) !== row.source || !(await blurWomenOn(env))) return later();
	// What a person decided about the video is stronger than what was found
	const { people, shown } = await decidedAbout(env as never, videoId, row.source);
	const places = answer.result === 'women' ? answer.places : { tracks: [] };
	const blurs = !shown && blursAnybody(decidedPlaces(places, people ?? NOTHING));
	if ((await saveVideoCheck(env as never, videoId, { of, result: blurs || !people ? answer.result : 'none' }, now, { found: answer.result })) !== 'written') return later();
	// Until this is ordered or kept, nobody knows where they are: a version that was made of marks alone does not have them
	if (answer.result === 'women') await env.SEARCH_DB!.prepare("UPDATE video_blur SET made_print = NULL WHERE video_id = ?1 AND job_id = ?2 AND state = 'checking' AND checked_at IS NULL").bind(videoId, jobId).run();
	// Nobody was found beside the marks, and their version plays already: it is not paid for again
	if (blurs && answer.result === 'none' && (await playsAlready(env, videoId, people!))) {
		await end('done', { checked: true });
		// Sound tracks that came during the check waited for the version it would have ordered
		await remakeForTracks(env, videoId);
		return { saved: true, making: false };
	}
	if (blurs && (await orderVersion(env, videoId, places, now, { check: { jobId, usedSeconds }, decided: people, source: row.source }))) return { saved: true, making: true };
	if (answer.result === 'women') await keepPlaces(env, videoId, jobId, places);
	// It could not be ordered: the team sees that, and can have it tried again
	await end(blurs ? 'failed' : 'done', { checked: true, ...(blurs ? { error: 'its version could not be ordered' } : {}) });
	if (answer.result === 'none') await env.SEARCH_DB!.prepare('UPDATE video_blur SET rev = NULL, decided_json = NULL WHERE video_id = ?1 AND job_id = ?2').bind(videoId, jobId).run();
	return { saved: true, making: false };
}

/** It was given out but never looked at: that was no try. */
export async function releaseVideo(env: MediaEnv, jobId: string, now = Date.now()): Promise<boolean> {
	const done = await env.SEARCH_DB!.prepare("UPDATE video_blur SET state = 'waiting', tries = MAX(tries - 1, 0), next_at = ?2, updated_at = ?2 WHERE job_id = ?1 AND state = 'checking'").bind(jobId, now).run();
	return !!done.meta.changes;
}

/** Without a check: nothing was marked, or the version of the marks is there */
const NO_VERSION_MISSING = '(decided_json IS NULL OR (made_rev IS NOT NULL AND rev IS made_rev))';
/**
 * Failed ones, and those that were too long, wait again: all, or the one. Where the check is done and only the version is missing, that is
 * ordered again and nothing is checked. One whose version was made of marks alone is checked. Of all, not those that took too long, as they would end the same.
 * One whose check ran out of its time is asked for once per encode (`again_job`): another check would be paid for and end the same. All of them together, for
 * whoever raised the limit, are not held to that.
 */
export async function recheckVideos(env: MediaEnv, videoId: string | null, now = Date.now()): Promise<number> {
	const done = await env.SEARCH_DB!.prepare(`UPDATE video_blur SET state = 'waiting', tries = 0, next_at = 0, rank = CASE WHEN ?2 IS NULL THEN rank ELSE 1 END, updated_at = ?1,
			again_job = CASE WHEN ?2 IS NOT NULL AND state = 'long' AND error = ?3 THEN encode_job ELSE again_job END
		WHERE state IN ('failed', 'long', 'done') AND checked_at IS NULL AND (state = 'long' OR ${NO_VERSION_MISSING}) AND (?2 IS NULL OR (video_id = ?2 AND NOT (state = 'long' AND error IS ?3 AND again_job IS encode_job)))`).bind(now, videoId, RAN_OUT).run();
	const { results } = await env.SEARCH_DB!.prepare(`SELECT video_id AS videoId FROM video_blur WHERE state = 'failed' AND (checked_at IS NOT NULL OR NOT ${NO_VERSION_MISSING}) AND (video_id = ?1 OR (?1 IS NULL AND error <> ?2)) LIMIT ${AT_ONCE}`)
		.bind(videoId, WOMEN_TOO_LONG).all<{ videoId: string }>();
	let ordered = 0;
	for (const one of results ?? []) if (await orderVersion(env, one.videoId, undefined, now, { from: 'failed' })) ordered++;
	return done.meta.changes + ordered;
}

export interface ChecksOverview {
	waiting: number;
	checking: number;
	/** All that were checked, and those of them with a blurred version made or under way */
	checked: number;
	blurred: number;
	making: number;
	/** Given up, in the check or in the making: they play as they are */
	failed: number;
	failures: { videoId: string; title: string; error: string; women: boolean }[];
	/** Hours of video checked this month (UTC), as the spending limit counts months */
	hoursThisMonth: number;
	long: { videoId: string; title: string; seconds: number; views: number }[];
	longCount: number;
}

/** For the admin. The money is the media Worker's to tell (`/internal/blur-budget`). */
export async function checksOverview(env: MediaEnv, now = Date.now()): Promise<ChecksOverview> {
	const db = env.SEARCH_DB!;
	const month = Date.parse(`${new Date(now).toISOString().slice(0, 7)}-01T00:00:00Z`);
	const [waiting, rows, long, failures] = await Promise.all([
		db.prepare(`SELECT COUNT(*) AS n ${WAITING}`).bind(now).first<{ n: number }>(),
		db.prepare(
			`SELECT SUM(state = 'checking') AS checking, SUM(checked_at IS NOT NULL) AS checked, SUM(state = 'done' AND rev IS NOT NULL) AS blurred, SUM(state = 'making') AS making,
				SUM(state = 'failed') AS failed, SUM(state = 'long') AS longCount, SUM(CASE WHEN checked_at >= ? THEN seconds ELSE 0 END) / 3600.0 AS hoursThisMonth FROM video_blur`,
		).bind(month).first<Record<string, number | null>>(),
		db.prepare(
			`SELECT b.video_id AS videoId, COALESCE(json_extract(s.payload, '$.title'), '') AS title, b.seconds, s.views FROM video_blur b JOIN search_videos s ON s.id = b.video_id
				WHERE b.state = 'long' ORDER BY s.views DESC, b.video_id LIMIT 100`,
		).all<ChecksOverview['long'][number]>(),
		db.prepare(
			`SELECT b.video_id AS videoId, COALESCE(json_extract(s.payload, '$.title'), '') AS title, COALESCE(b.error, '') AS error, (b.places IS NOT NULL OR b.decided_json IS NOT NULL) AS women
				FROM video_blur b LEFT JOIN search_videos s ON s.id = b.video_id WHERE b.state = 'failed' ORDER BY b.updated_at DESC, b.video_id LIMIT 100`,
		).all<{ videoId: string; title: string; error: string; women: number }>(),
	]);
	const n = (name: string) => rows?.[name] ?? 0;
	return {
		waiting: waiting?.n ?? 0, checking: n('checking'), checked: n('checked'), blurred: n('blurred'), making: n('making'), failed: n('failed'),
		failures: (failures.results ?? []).map((f) => ({ ...f, women: !!f.women })),
		hoursThisMonth: Math.round(n('hoursThisMonth') * 10) / 10, long: long.results ?? [], longCount: n('longCount'),
	};
}
