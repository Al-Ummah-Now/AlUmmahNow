/**
 * What the team's page about blurred women shows beside the cases (docs/features/blur-women.md §The team's page): the pictures
 * and videos that could not be checked, that wait and that are blurred, the numbers above them, and "Try again". What is under a
 * takedown is in none of it, as in the list of the cases (blur-corrections.ts).
 */
import { longestToCheck, PICTURE_BLUR_TABLE, WOMEN_STOPPED } from '@al-ummah/shared-types';
import { logger } from '../logger';
import { CorrectionError, mustBeOn, notAmong, NOT_HELD, pictureNotHeld, readSubject, videoNotHeld, videoOfPicture, type CorrectionsEnv, type Kind } from './blur-corrections';
import { signAddressesInText } from '../../middleware/bunny-signing';
import { guardAnswerText } from './blur-guard';
import { applyPlayback, choosePlayback } from './playback';
import { isVideoMediaPublic, isVideoReady, type VisibilityFields } from '../visibility';
import { greyUrl, shownPictures } from './picture-blur';
import { publicUrl, recheckFailed } from './picture-check';
import { checksOverview, recheckVideos, WAITING } from './video-blur-queue';

export type ListsEnv = CorrectionsEnv & { MEDIA_WORKER?: { fetch(input: string, init?: RequestInit): Promise<Response> }; INTERNAL_API_KEY?: string | { get(): Promise<string> } };

export const LISTS = ['failed', 'waiting', 'blurred'] as const;
export type ListName = (typeof LISTS)[number];
/** long: for the monthly limit. check: it failed. version: women were found, and their version could not be made. stopped: uploads needed its place */
export type NotFinished = 'long' | 'check' | 'version' | 'stopped';
/** making: women were found, and their version is being made */
export type Reason = NotFinished | 'making';

export interface SubjectName {
	/** A video's */
	title: string | null;
	titleLocalized: Record<string, string> | null;
	/** What a picture is, as in `image_owners.kind`; null: nothing says it */
	pictureKind: string | null;
	channelName: string | null;
	/** Of a picture that belongs to no channel */
	ownerName: string | null;
	/** What everybody sees: the picture, or a video's */
	image: string | null;
}
export interface ListItem extends SubjectName {
	kind: Kind;
	subject: string;
	at: number;
	reason: Reason | null;
	seconds: number | null;
}

/** A row `v` whose video a check can take now, also one that was done with an older encode: until it was looked at, it is in line whatever the row says */
const TAKEN = `EXISTS (SELECT 1 ${WAITING} AND m.video_id = v.video_id)`;
/** One query for each list: kind, subject, at, rank, reason, seconds, tie (orders what has the same time; a picture's path stays out of the addresses a cursor is in). `?1`: now */
const videos = (columns: { at: string; rank?: string; reason?: string; seconds: string }, from: string, id: string) =>
	`SELECT 'video' AS kind, ${id} AS subject, COALESCE(${columns.at}, 0) AS at, ${columns.rank ?? '0'} AS rank, ${columns.reason ?? 'NULL'} AS reason, ${columns.seconds} AS seconds, ${id} AS tie ${from} AND ${videoNotHeld(id)}`;
const pictures = (state: string, at: string, reason = 'NULL') =>
	`SELECT 'picture' AS kind, p.path AS subject, ${at} AS at, 0 AS rank, ${reason} AS reason, NULL AS seconds, p.clear_rev AS tie FROM ${PICTURE_BLUR_TABLE} p WHERE p.state = '${state}' AND ?1 > 0 AND ${pictureNotHeld('p.path')}`;
/**
 * In line, but not among those a check can take now (WAITING): being checked or made, put off until the next try, or while a new encode
 * runs. One that is not public waits only while the team asked for it, as the queue takes no other.
 */
const UNDER_WAY = `FROM video_blur v WHERE (v.state = 'making' OR (v.state = 'checking' AND v.next_at > ?1)
	OR (v.state IN ('waiting', 'checking') AND (v.rank > 0 OR EXISTS (SELECT 1 FROM search_videos s WHERE s.id = v.video_id AND s.visible = 1)))) AND NOT ${TAKEN}`;
const SQL: Record<ListName, string> = {
	failed: `${videos({ at: 'v.updated_at', seconds: 'v.seconds',
		reason: `CASE WHEN v.state = 'long' THEN 'long' WHEN v.places IS NULL AND v.decided_json IS NULL THEN 'check' WHEN v.error = '${WOMEN_STOPPED}' THEN 'stopped' ELSE 'version' END` },
	`FROM video_blur v WHERE v.state IN ('failed', 'long') AND NOT ${TAKEN}`, 'v.video_id')} UNION ALL ${pictures('failed', 'p.updated_at', "'check'")}`,
	waiting: `${videos({ at: 's.created_at', rank: 'COALESCE(b.rank, 0)', seconds: 'm.duration_seconds' }, WAITING, 'm.video_id')} UNION ALL ${videos({ at: 'v.created_at', rank: 'v.rank', reason: "CASE v.state WHEN 'making' THEN 'making' END", seconds: 'v.seconds' }, UNDER_WAY, 'v.video_id')} UNION ALL ${pictures('waiting', 'p.created_at')}`,
	blurred: `${videos({ at: 'COALESCE(v.checked_at, v.updated_at)', seconds: 'v.seconds' }, `FROM video_blur v WHERE v.state = 'done' AND v.rev IS NOT NULL AND NOT ${TAKEN}`, 'v.video_id')} UNION ALL ${pictures('women', 'p.updated_at')}`,
};

const key = (kind: Kind, subject: string) => `${kind}:${subject}`;

type NamedVideo = { id: string; title?: string | null; titleLocalized?: Record<string, string> | null; channelName: string | null; thumbnailUrl?: string | null };
/**
 * Videos as everybody gets them. These answers don't pass the guard, as `look` gives the clear version: so what tells of a video goes through
 * its function here, with every kind of address (ours, Bunny's, an uploaded cover), and is signed after it like any answer.
 */
async function asEverybodySees<T extends { id: string }>(env: CorrectionsEnv, videos: T[]): Promise<T[]> {
	if (!videos.length) return [];
	const text = await guardAnswerText(JSON.stringify(videos), env as never);
	const signed = await signAddressesInText(env as never, text).catch((error: unknown) => {
		logger.warn('[BlurLists] Addresses not signed', { error: error instanceof Error ? error.message : String(error) });
		return text;
	});
	return JSON.parse(signed) as T[];
}

/**
 * What plays of a video for everybody, for the page of its case. Null: nothing does, or it can't be told now, which closes no case. Nor of one
 * that is not public and ready (its first check is not over): anybody on the team can make a case of any video, so that one is played only with `look`, which is written down.
 */
export async function previewOf(env: CorrectionsEnv, id: string): Promise<{ playUrl: string | null; videoUrl: string | null; sources: { src: string }[] } | null> {
	try {
		const video = (await readSubject(env, 'video', id))?.video as (VisibilityFields & { playUrl?: string; videoUrl?: string }) | undefined;
		if (!video || !isVideoMediaPublic(video) || !isVideoReady(video)) return null;
		const choice = await choosePlayback(env as never, video as never, { context: 'blur-case' });
		const [seen] = await asEverybodySees(env, [applyPlayback<{ id: string; playUrl?: string; videoUrl?: string; sources?: { src: string }[] }>({ id, playUrl: video.playUrl, videoUrl: video.videoUrl }, choice, video as never)]);
		const { playUrl, videoUrl, sources } = seen!;
		return playUrl || videoUrl || sources?.length ? { playUrl: playUrl || null, videoUrl: videoUrl || null, sources: (sources ?? []).filter((s) => s.src) } : null;
	} catch (error) {
		logger.warn('[BlurLists] No preview of a case', { id, error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

/** What the team calls each of them. No name where the index has none yet. */
export async function namesOf(env: CorrectionsEnv, files: readonly { kind: Kind; subject: string }[]): Promise<(file: { kind: Kind; subject: string }) => SubjectName> {
	const ids = (kind: Kind) => JSON.stringify(files.filter((f) => f.kind === kind).map((f) => f.subject));
	const channel = "LEFT JOIN content_ownership ch ON ch.kind = 'channel' AND ch.id =";
	type Row = { subject: string; title?: string | null; image?: string | null; localized?: string | null; pictureKind?: string; channelName: string | null; ownerName?: string | null };
	const [ofVideos, ofPictures] = await env.SEARCH_DB!.batch<Row>([
		env.SEARCH_DB!.prepare(`SELECT j.value AS subject, COALESCE(json_extract(s.payload, '$.title'), v.admin_title) AS title, json_extract(s.payload, '$.titleLocalized') AS localized, json_extract(s.payload, '$.thumbnailUrl') AS image, ch.admin_title AS channelName
			FROM json_each(?) j LEFT JOIN search_videos s ON s.id = j.value LEFT JOIN content_ownership v ON v.kind = 'video' AND v.id = j.value ${channel} COALESCE(v.channel_id, s.channel_id)`).bind(ids('video')),
		env.SEARCH_DB!.prepare(`SELECT i.path AS subject, i.kind AS pictureKind, ch.admin_title AS channelName, COALESCE(u.admin_title, u.handle) AS ownerName
			FROM json_each(?) j JOIN image_owners i ON i.path = j.value ${channel} i.channel_id LEFT JOIN content_ownership u ON u.kind = 'profile' AND u.id = i.owner_id`).bind(ids('picture')),
	]);
	const paths = files.filter((f) => f.kind === 'picture').map((f) => f.subject);
	const [seen, shown, grey] = await Promise.all([
		asEverybodySees<NamedVideo>(env, (ofVideos?.results ?? []).map((v) => ({ id: v.subject, title: v.title, titleLocalized: v.localized ? (JSON.parse(v.localized) as Record<string, string>) : null, channelName: v.channelName, thumbnailUrl: v.image }))),
		shownPictures(env, paths), greyUrl(env),
	]);
	const pictureOf = (path: string) => {
		const what = shown.get(path);
		return !what ? publicUrl(env, path) : 'url' in what ? what.url : grey;
	};
	const named = new Map<string, SubjectName>();
	for (const { subject, image } of ofVideos?.results ?? []) {
		const v = seen.find((one) => one.id === subject);
		named.set(key('video', subject), { title: v?.title || null, titleLocalized: v?.titleLocalized ?? null, pictureKind: null, channelName: v?.channelName ?? null, ownerName: null, image: image ? (v?.thumbnailUrl ?? grey) : null });
	}
	for (const p of ofPictures?.results ?? []) named.set(key('picture', p.subject), { title: null, titleLocalized: null, pictureKind: p.pictureKind ?? null, channelName: p.channelName, ownerName: p.ownerName ?? null, image: pictureOf(p.subject) });
	return ({ kind, subject }) =>
		named.get(key(kind, subject)) ?? { title: null, titleLocalized: null, pictureKind: kind === 'picture' && videoOfPicture(subject) ? 'video_thumbnail' : null, channelName: null, ownerName: null, image: kind === 'picture' ? pictureOf(subject) : null };
}

/** The place after the last one that was read. Files that leave the list or join it meanwhile move nobody over it. */
export interface ListPlace {
	rank: number;
	at: number;
	tie: string;
}
/** Newest first, but before all what the team waits for. `withheld`: something of this page can't be shown, as its record tells (a takedown, the trash) and the database does not. */
export async function listFiles(env: CorrectionsEnv, list: ListName, { limit, after, without = [] }: { limit: number; after?: ListPlace; without?: readonly string[] }, now = Date.now()): Promise<{ items: ListItem[]; total: number; next: ListPlace | null; withheld: boolean }> {
	await mustBeOn(env);
	const [rows, count] = await Promise.all([
		env.SEARCH_DB!.prepare(`SELECT * FROM (${SQL[list]}) WHERE (?3 IS NULL OR rank < ?3 OR (rank = ?3 AND (at < ?4 OR (at = ?4 AND tie > ?5)))) AND ${notAmong('?6', 'kind', 'subject')} ORDER BY rank DESC, at DESC, tie LIMIT ?2`)
			.bind(now, limit + 1, after?.rank ?? null, after?.at ?? null, after?.tie ?? null, JSON.stringify(without)).all<Omit<ListItem, keyof SubjectName> & { rank: number; tie: string }>(),
		countOf(env, list, now, without),
	]);
	const all = (rows.results ?? []).slice(0, limit);
	const last = all.at(-1);
	const more = (rows.results ?? []).length > limit;
	// Some takedowns are only on the record
	const there = await Promise.all(all.map(({ kind, subject }) => readSubject(env, kind, subject)));
	const shown = all.filter((_, i) => there[i]);
	const nameOf = await namesOf(env, shown);
	return { items: shown.map(({ rank: _rank, tie: _tie, ...file }) => ({ ...file, ...nameOf(file) })), total: count, next: more && last ? { rank: last.rank, at: last.at, tie: last.tie } : null, withheld: shown.length < all.length };
}

const countOf = async (env: CorrectionsEnv, list: ListName, now: number, without: readonly string[]): Promise<number> =>
	(await env.SEARCH_DB!.prepare(`SELECT COUNT(*) AS n FROM (${SQL[list]}) WHERE ${notAmong('?2', 'kind', 'subject')}`).bind(now, JSON.stringify(without)).first<{ n: number }>())?.n ?? 0;

/** What the media Worker keeps of the month's money (apps/media blur-budget.ts) */
export interface BudgetView {
	month: string;
	limit: number | null;
	spent: number;
	reserved: number;
	/** The longest that the check of one video may take */
	videoSeconds: number;
	/** Checks of videos wait for the next month since then */
	reachedAt: string | null;
}
/** Null: the media Worker did not say. */
async function budgetNow(env: ListsEnv): Promise<BudgetView | null> {
	try {
		const secret = env.INTERNAL_API_KEY;
		const answer = await env.MEDIA_WORKER!.fetch('https://media.internal/internal/blur-budget', { headers: { 'X-API-Key': (typeof secret === 'string' ? secret : await secret?.get()) ?? '' } });
		if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
		return (await answer.json()) as BudgetView;
	} catch (error) {
		logger.warn('[BlurLists] The month\'s money is not known', { error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

/** The tabs' counts and the numbers above them: pictures and videos together, but for the hours, which are of videos. */
export async function blurOverview(env: ListsEnv, now = Date.now(), without: readonly string[] = []) {
	await mustBeOn(env);
	const db = env.SEARCH_DB!;
	const cases = (status: string) => db.prepare(`SELECT COUNT(*) AS n FROM blur_cases b WHERE status = '${status}' AND ${NOT_HELD} AND ${notAmong('?1', 'b.kind', 'b.subject')}`).bind(JSON.stringify(without)).first<{ n: number }>();
	const [open, decided, failed, waiting, blurred, checks, checkedPictures, budget] = await Promise.all([
		cases('open'), cases('decided'), ...LISTS.map((list) => countOf(env, list, now, without)) as [Promise<number>, Promise<number>, Promise<number>],
		checksOverview(env as never, now), db.prepare(`SELECT COUNT(*) AS n FROM ${PICTURE_BLUR_TABLE} WHERE state IN ('none', 'women')`).first<{ n: number }>(), budgetNow(env),
	]);
	return { counts: { open: open?.n ?? 0, failed, waiting, blurred, decided: decided?.n ?? 0 }, checked: checks.checked + (checkedPictures?.n ?? 0), hoursThisMonth: checks.hoursThisMonth, budget };
}

/** `long`: it stays too long for the month's limit, or its check ran out of its time again, and nothing was asked for. `nothing`: it is not one that was given up, or it is in line already. */
export async function tryAgain(env: ListsEnv, kind: Kind, subject: string, now = Date.now()): Promise<'waiting' | 'long' | 'nothing'> {
	await mustBeOn(env);
	const found = await readSubject(env, kind, subject);
	if (!found) throw new CorrectionError('not_found');
	if (found.picture) return (await recheckFailed(env, found.picture.clearRev, now)) ? 'waiting' : 'nothing';
	const row = await env.SEARCH_DB!.prepare(`SELECT v.seconds, ${TAKEN} AS taken FROM video_blur v WHERE v.video_id = ?2 AND v.state = 'long'`).bind(now, subject).first<{ seconds: number | null; taken: number }>();
	if (row?.taken) return 'nothing';
	if (row) {
		const budget = await budgetNow(env);
		if (budget && (row.seconds ?? 0) > longestToCheck(budget.videoSeconds)) return 'long';
	}
	return (await recheckVideos(env as never, subject, now)) ? 'waiting' : row ? 'long' : 'nothing';
}
