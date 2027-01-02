/**
 * When the check for women was wrong (docs/features/blur-women.md §Corrections): people say so, somebody on the team
 * decides, and the picture or video becomes what was decided. Whether the caller may ask or decide is checked by who calls
 * this, but for two things that only these tables know: how much one person may ask for, and that nobody decides about
 * their own.
 *
 * A decision is written down first and carried out after that (`apply`), each step of which can be done again: what stops
 * halfway is finished by the cron (finishCorrections). One at a time carries a case out (`claim`), and goes on with what
 * was decided meanwhile, so the last decision is the one that stays.
 *
 * In a video a decision changes only the check's answer (`womenBlur.result`), never its versions: whoever moves those
 * between the public and the private folder always finds them in the record. A check's answer comes through here too
 * (saveVideoCheck), so that it never takes the place of what a person decided.
 */
import { blurPlay, channelRoleOf, ERASED_USER_ID, PICTURE_BLUR_TABLE, reportNeedsAction, resolveNeedsAction, type ErrorReporterEnv, type ExecutionContextLike, type PictureBlur, type WomenBlur } from '@al-ummah/shared-types';
import { blurWomenOn } from '../blur-women';
import { loadChannelRecord, ownerOfRecord } from '../channelAccess';
import { isUploadRow, lookupImageOwner } from '../csam/imageOwners';
import { logger } from '../logger';
import { enqueueNotification, type NotificationsEnv } from '../notifications';
import { isPictureUnderTakedown, isUnderTakedown, underTakedown, pictureNamedByCase } from '../privacy/erase-targets';
import R2Repository from '../r2Repo';
import { imagePathInRoot } from './imageFiles';
import { blurGreyPictures, setPictureState, type PictureCase, type PictureCheckEnv } from './picture-check';
import { followUpRenditions } from './r2-delivery';
import { contentOf, isHeld, writeAnswer, type AnsweredVideo, type Result } from './video-blur-answer';
import { checkFirst, checkGivenUp, finishedEncode, placesOfVideo, versionForDecision, versionOfMarks } from './video-blur-make';
import { blursAnybody, coveredBy, decidedPlaces, EVERYBODY_SHOWN, NOTHING, peopleOf, saidOf, saidOfOthers, thatFits, type Mark, type VideoDecision } from './video-blur-people';

export type CorrectionsEnv = PictureCheckEnv & { channels?: R2Bucket; queue?: NotificationsEnv['queue'] };
export type Kind = 'picture' | 'video';
export type Want = 'show' | 'blur';
/** keep: as it is. show: no woman is in it. blur: a picture, all of it. people: in a video, person by person and place by place; never all of its picture */
export type Decision = 'keep' | 'show' | 'blur' | 'people';
export interface People {
	/** People the check found, by their number in it (readCorrection). Who is left out stays as decided before */
	people: { n: number; show: boolean }[];
	/** Everybody it missed: where in the picture, as parts of its width and height, and how long. All of them, as they replace those before */
	marks: Mark[];
}

/** What one person may ask for in a day, for all pictures and videos together */
export const REQUESTS_A_DAY = 5;
/** Requests of each kind kept for one file until somebody decides, and again after that, so that the one never takes the other's places. More say nothing new, and bring nothing back into the list */
export const REQUESTS_A_FILE = 20;
export const UNDO_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const MINUTE_MS = 60 * 1000;
/** The owner is told when nobody can undo it any more, nor is at it */
export const TELL_MS = UNDO_MS + MINUTE_MS;
/** A notice that could not be sent so often in a row, ten minutes apart, is no passing trouble: the team is told, and again after as many more (one item) */
export const TELL_TRIES = 3;
/** As long as one may take to carry a case out, and as long as the cron leaves a new decision to who made it */
const LEASE_MS = 2 * MINUTE_MS;
const HOUR_MS = 60 * MINUTE_MS;
const AT_ONCE = 10;
export const PAGE = 30;

/** A mark is this long before and after the moment of a report, until the team says otherwise; and how long one may be */
export const MARK_MARGIN_MS = 10_000;
export const MARK_MS = [1000, 10 * 60_000] as const;
/** The largest part of the picture that all marks of a moment may blur, with what is added around each: all of a video's picture is never blurred */
export const MARK_PART = 0.8;
export const MARKS = 200;

/** not_checked: a video that is checked next now. no_place: in a video it has to be said where she is. too_large: the marks of one moment take nearly all of the picture. past_end: a mark begins after the end of the video */
export type CorrectionProblem = 'not_checked' | 'no_place' | 'too_large' | 'past_end' | 'not_found' | 'nothing_to_correct' | 'not_owner' | 'already_decided' | 'too_many' | 'own' | 'changed' | 'too_late' | 'off';
export class CorrectionError extends Error {
	constructor(readonly code: CorrectionProblem) {
		super(code);
	}
}

/** A takedown, the trash or the switch forbids it for now: no fault, so it is not counted as one */
class NotNow extends Error {}
/** Time goes on from `now` while the work is done: a claim counts from when it is made */
function clockFrom(now: number): () => number {
	const started = Date.now();
	return () => now + (Date.now() - started);
}

type Video = Parameters<typeof blurPlay>[0] & AnsweredVideo & { id: string; userId?: string; uploadedBy?: string; createdBy?: string; channelId?: string };
interface Case extends PictureCase {
	/** The picture's path, or the video's id */
	subject: string;
	ofRev: string;
	kind: Kind;
	source: string;
	status: 'idle' | 'open' | 'decided';
	waitingSince: number | null;
	decision: Decision | null;
	decidedBy: string | null;
	decidedAt: number | null;
	decidedVersion: number | null;
	appeal: number;
	decisions: number;
	undoJson: string | null;
	targetJson: string | null;
	apply: 'none' | 'due' | 'done' | 'waits' | 'moot';
	tries: number;
	/** From then on the owner who asked is told; null: nobody is to be */
	tellAt: number | null;
	tellJson: string | null;
}
/** What became of it for its owner. partly: in a video some are shown and others stay blurred */
type Outcome = 'shown' | 'partly' | 'kept';
interface Tell {
	/** Who was shown, one by one, before the decisions that are not told yet: only who is shown beside them was corrected */
	seen?: string[];
	told?: { what: Outcome; at: number };
	/** How often in a row it could not be sent */
	failed?: number;
}
/**
 * A video: the check's answer as it is to be; null: it has none. `clear`: it played clear when this was decided, and does until its version is there.
 * `alone`: the check that an earlier decision needed was given up too, so this one is carried out without any
 */
type Target = { picture: 'none' | 'women' | 'failed' } | { video: Result; people?: VideoDecision; clear?: true; alone?: true };
/** What the file is now, and who it belongs to */
interface Subject {
	source: string;
	rev: string;
	now: Target;
	/** Who may say that there is no woman in it */
	owners: string[];
	/** Everybody it may belong to, also by a guess, and the members of its channel: none of them decides */
	involved: (userId: string) => boolean;
	video?: Video;
	picture?: PictureBlur;
	/** A takedown is about it, of which nobody here is told, or it is in the trash: nothing may be done to it */
	held: boolean;
}

const COLUMNS = `id, kind, subject, source, of_rev AS ofRev, status, waiting_since AS waitingSince, decision, decided_by AS decidedBy, decided_at AS decidedAt, decided_version AS decidedVersion, appeal, decisions,
	undo_json AS undoJson, target_json AS targetJson, apply, tries, tell_at AS tellAt, tell_json AS tellJson, version, claim`;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const videosOf = (env: CorrectionsEnv) => new R2Repository<Video>(env.videos!);
const readCase = (env: CorrectionsEnv, id: string) => env.SEARCH_DB!.prepare(`SELECT ${COLUMNS} FROM blur_cases WHERE id = ?`).bind(id).first<Case>();

const resultOf = (video: Video): Result => video.womenBlur?.result ?? null;

/** The video whose cover a picture is, by its path. Null: of none. */
export const videoOfPicture = (path: string): string | null => /^\/(?:pub\/thumbs|thumbnails)\/([^/]+)\//.exec(path.startsWith('/pub/') ? path : imagePathInRoot(path))?.[1] ?? null;

/** The same in SQL: a column with a path */
const coveredVideo = (path: string) =>
	`(SELECT substr(f.rest, 1, instr(f.rest, '/') - 1) FROM (SELECT CASE WHEN ${path} LIKE '/pub/thumbs/%' THEN substr(${path}, 13) WHEN ${path} LIKE '/thumbnails/%' OR ${path} LIKE '/env/%/thumbnails/%' THEN substr(${path}, instr(${path}, '/thumbnails/') + 12) END AS rest) f)`;

/** Who a picture belongs to. A row that was guessed from a record proves nobody's (isUploadRow) */
async function pictureOwners(env: CorrectionsEnv, path: string) {
	const by = await lookupImageOwner(env.SEARCH_DB, path);
	const channel = by?.channelId ? await loadChannelRecord(env as never, by.channelId) : null;
	const uploader = by?.ownerId && isUploadRow(by.createdAt) ? by.ownerId : null;
	return { by, channel, owners: [uploader, (channel as { userId?: string } | null)?.userId].filter((id): id is string => !!id) };
}

/** Null: not there. Neither is a video without an encode of its own (`r2.rev`): no check can look at it, and it has no blurred version. */
async function findSubject(env: CorrectionsEnv, kind: Kind, subject: string): Promise<Subject | null> {
	const db = env.SEARCH_DB!;
	const partOf = async (video: Video | null): Promise<(userId: string) => boolean> => {
		if (!video) return () => false;
		const channel = video.channelId ? await loadChannelRecord(env as never, video.channelId) : null;
		const names = [video.userId, video.uploadedBy, video.createdBy];
		return (userId) => names.includes(userId) || !!channelRoleOf(channel, userId);
	};
	if (kind === 'video') {
		const video = await videosOf(env).getObject(subject);
		// Before its check, the encode that will be looked at
		const rev = video?.womenBlur?.of ?? video?.r2?.rev;
		if (!video || !rev) return null;
		const held = isHeld(video) || (await isUnderTakedown(db, [{ kind: 'video', id: subject }]));
		const owner = await ownerOfRecord(env as never, video);
		return { source: contentOf(video), rev, now: { video: resultOf(video) }, owners: owner ? [owner] : [], involved: await partOf(video), video, held };
	}
	const picture = await db.prepare(`SELECT path, state, clear, clear_rev AS clearRev, ext, shown_rev AS shownRev, shown_ext AS shownExt FROM ${PICTURE_BLUR_TABLE} WHERE path = ?`).bind(subject).first<PictureBlur>();
	if (!picture) return null;
	const { by, channel, owners } = await pictureOwners(env, subject);
	const folder = videoOfPicture(subject);
	const targets = [
		...(by?.ownerId ? [{ kind: 'user' as const, id: by.ownerId }] : []),
		...(by?.channelId ? [{ kind: 'channel' as const, id: by.channelId }] : []),
		...(folder ? [{ kind: 'video' as const, id: folder }] : []),
	];
	const takedown = (targets.length > 0 && (await isUnderTakedown(db, targets))) || (await isPictureUnderTakedown(db, subject));
	// A live stream's cover is in a folder of its own too
	const ofVideo = folder && env.videos ? ((await videosOf(env).getObject(folder)) ?? (await videosOf(env).getObject(`livestream:${folder}`))) : null;
	const partOfVideo = await partOf(ofVideo);
	return {
		source: picture.clearRev,
		rev: picture.clearRev,
		now: { picture: picture.state === 'waiting' ? 'failed' : picture.state },
		owners,
		involved: (userId) => by?.ownerId === userId || !!channelRoleOf(channel, userId) || partOfVideo(userId),
		picture,
		held: takedown || (!!ofVideo && isHeld(ofVideo)),
	};
}
/** What the team may see and decide about. */
export async function readSubject(env: CorrectionsEnv, kind: Kind, subject: string): Promise<Subject | null> {
	const found = await findSubject(env, kind, subject);
	return found?.held ? null : found;
}

/**
 * The case of this file, made when there is none. One that was about another file starts again. After a new encode of the
 * same file what was asked and decided stays, but for what named the version before.
 */
function caseStatements(db: D1Database, kind: Kind, subject: string, { source, rev }: Pick<Subject, 'source' | 'rev'>, now: number, askedBy: string | null = null): D1PreparedStatement[] {
	return [
		db.prepare(
			`INSERT INTO blur_cases (id, kind, subject, source, of_rev, created_at, updated_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?6
				WHERE ?7 IS NULL OR (SELECT COUNT(*) FROM blur_requests WHERE user_id = ?7 AND created_at > ?8) < ${REQUESTS_A_DAY} ON CONFLICT (kind, subject) DO NOTHING`,
		).bind(crypto.randomUUID(), kind, subject, source, rev, now, askedBy, now - DAY_MS),
		db.prepare(
			`UPDATE blur_cases SET source = ?3, of_rev = ?4, status = 'idle', waiting_since = NULL, rank = NULL, decision = NULL, decided_by = NULL, decided_at = NULL, decided_version = NULL, appeal = 0, decisions = 0, undo_json = NULL,
				target_json = NULL, apply = 'none', tries = 0, next_at = 0, tell_at = NULL, tell_json = NULL, version = version + 1, updated_at = ?5 WHERE kind = ?1 AND subject = ?2 AND source <> ?3 RETURNING id`,
		).bind(kind, subject, source, rev, now),
		db.prepare(
			`UPDATE blur_cases SET of_rev = ?3, undo_json = NULL, apply = CASE WHEN apply = 'none' OR json_extract(target_json, '$.people') IS NOT NULL THEN apply ELSE 'moot' END, version = version + 1, updated_at = ?4
				WHERE kind = ?1 AND subject = ?2 AND of_rev <> ?3`,
		).bind(kind, subject, rev, now),
	];
}

/** A case that starts again has nobody to tell: what the team was told about its notice is over */
const startedAgain = (env: CorrectionsEnv, done: D1Result | undefined) => {
	for (const { id } of (done?.results ?? []) as { id: string }[]) noticeIsOver(env, id);
};

const caseOf = (db: D1Database, kind: Kind, subject: string) => db.prepare(`SELECT ${COLUMNS} FROM blur_cases WHERE kind = ? AND subject = ?`).bind(kind, subject).first<Case>();

export const mustBeOn = async (env: CorrectionsEnv) => {
	if (!(await blurWomenOn(env))) throw new CorrectionError('off');
};

/**
 * The round of a request that says nothing new to the team, which never sees it. For who sent it, it is like any other: it counts
 * against the day, is in the copy of their data, stays as long and goes with the account, so that nothing tells the two apart.
 */
const COUNTED = -1;
interface Asks {
	first: number | null;
	at: number | null;
	round: number | null;
}
/** What this owner asked about this file: when first and last, and whether they used their one more time */
const ownerAsks = (env: CorrectionsEnv, { id, source }: Case, userId: string) =>
	env.SEARCH_DB!.prepare("SELECT MIN(created_at) AS first, MAX(created_at) AS at, MAX(round) AS round FROM blur_requests WHERE case_id = ? AND source = ? AND user_id = ? AND owner = 1 AND want = 'show'").bind(id, source, userId).first<Asks>();
/** They had asked when it was decided */
const askedBefore = (one: Case, asks: Asks | null): boolean => !!asks?.first && asks.first <= (one.decidedAt ?? 0);
/** Somebody decided about what this owner had asked: they don't ask again about this picture, but once more where `appeal` says so */
const ownerWasHeard = (one: Case, asks: Asks | null): boolean => askedBefore(one, asks) && (!one.appeal || !!asks?.round);
/** It was decided, and they will be told when that can't be undone any more: until then no answer tells it */
const isUntold = (one: Case, asks: Asks | null): boolean => one.tellAt !== null && askedBefore(one, asks);
/** What the owner asked waits for a decision */
const ownerWaits = (one: Case, asks: Asks | null): boolean => one.status === 'open' && !!asks?.at && asks.at > (one.decidedAt ?? 0);

/**
 * Somebody says the check was wrong. `joined`: they said so before, or enough others did. It joins the list and changes
 * nothing by itself. What they are told never says more than what they see: a report that a woman is not blurred is kept
 * also when nobody checked the file yet, and when nothing may be done to it (the team is not shown that one). About a
 * picture that is blurred already it is answered the same, as who reports it may not see that.
 */
export async function requestCorrection(env: CorrectionsEnv, { kind, subject, userId, want, atMs }: { kind: Kind; subject: string; userId: string; want: Want; atMs?: number }, now = Date.now()): Promise<{ result: 'stored' | 'joined' }> {
	const db = env.SEARCH_DB!;
	await mustBeOn(env);
	const found = await findSubject(env, kind, subject);
	if (!found) throw new CorrectionError('not_found');
	const owner = found.owners.includes(userId);
	// In a blurred video one of several may be missed; a picture is blurred or not
	const wrong = found.picture ? (found.picture.state === 'women') === (want === 'show') : want === 'blur' || blurPlay(found.video!).play === 'blurred';
	// A picture is shown to nobody but its owner, so nobody else can tell
	if (kind === 'picture' && want === 'show' && !owner) throw new CorrectionError('not_owner');
	const unheard = !wrong && !!found.picture && !owner;
	if (!wrong && !unheard) throw new CorrectionError('nothing_to_correct');
	const before = await caseOf(db, kind, subject);
	const asks = owner && want === 'show' && before?.source === found.source ? await ownerAsks(env, before, userId) : null;
	const untold = !!asks && isUntold(before!, asks);
	if (kind === 'picture' && asks && !untold && ownerWasHeard(before!, asks) && !ownerWaits(before!, asks)) throw new CorrectionError('already_decided');

	const id = crypto.randomUUID();
	// Before they are told they have no new time to ask
	const round = untold ? Math.max(asks.round ?? 0, 0) : asks && (before!.appeal || askedBefore(before!, asks)) ? 1 : 0;
	const at = kind === 'video' && want === 'blur' && atMs !== undefined ? Math.min(atMs, lengthOf(found) ?? atMs) : null;
	const room = `(SELECT COUNT(*) FROM blur_requests WHERE case_id = c.id AND source = c.source AND want = ?5 AND round >= 0 AND COALESCE(heard_at, created_at) > COALESCE(c.decided_at, 0)) < ${REQUESTS_A_FILE}`;
	const made = caseStatements(db, kind, subject, found, now, userId);
	const results = await db.batch([
		...made,
		// One that was only counted, and said again when the team can hear it
		db.prepare(
			`UPDATE blur_requests SET id = ?1, round = ?6, heard_at = ?9 WHERE user_id = ?4 AND want = ?5 AND round = ${COUNTED} AND ?8 = 0 AND EXISTS (SELECT 1 FROM blur_cases c WHERE c.id = case_id AND c.kind = ?2 AND c.subject = ?3 AND c.source = ?7 AND blur_requests.source = ?7 AND ${room})
				AND NOT EXISTS (SELECT 1 FROM blur_requests r WHERE r.case_id = blur_requests.case_id AND r.source = ?7 AND r.user_id = ?4 AND r.want = ?5 AND r.round = ?6)`,
		).bind(id, kind, subject, userId, want, round, found.source, unheard ? 1 : 0, now),
		// The limits in the one statement, so that requests sent together can't pass them
		db.prepare(
			`INSERT INTO blur_requests (id, case_id, source, user_id, want, owner, round, created_at, at_ms, heard_at)
				SELECT ?1, c.id, c.source, ?4, ?5, ?6, ?7, ?8, ?11, ?8 FROM blur_cases c WHERE c.kind = ?2 AND c.subject = ?3 AND c.source = ?9 AND ?12 = 0
					AND (SELECT COUNT(*) FROM blur_requests WHERE user_id = ?4 AND created_at > ?10) < ${REQUESTS_A_DAY}
					AND ${room}
				ON CONFLICT DO NOTHING`,
		).bind(id, kind, subject, userId, want, owner ? 1 : 0, round, now, found.source, now - DAY_MS, at, unheard ? 1 : 0),
		db.prepare(
			`INSERT INTO blur_requests (id, case_id, source, user_id, want, owner, round, created_at, at_ms)
				SELECT ?1, c.id, c.source, ?4, ?5, ?6, ${COUNTED}, ?7, ?11 FROM blur_cases c WHERE c.kind = ?2 AND c.subject = ?3 AND c.source = ?8
					AND (SELECT COUNT(*) FROM blur_requests WHERE user_id = ?4 AND created_at > ?9) < ${REQUESTS_A_DAY}
					AND NOT EXISTS (SELECT 1 FROM blur_requests WHERE case_id = c.id AND source = ?8 AND user_id = ?4 AND want = ?5 AND round = ?10)
				ON CONFLICT DO NOTHING`,
		).bind(crypto.randomUUID(), kind, subject, userId, want, owner ? 1 : 0, now, found.source, now - DAY_MS, round, at),
		db.prepare(
			`UPDATE blur_cases SET waiting_since = CASE WHEN status = 'open' THEN waiting_since ELSE ?4 END, rank = CASE WHEN status = 'open' THEN rank ELSE ?4 END, status = 'open', version = version + 1, updated_at = ?4
				WHERE kind = ?1 AND subject = ?2 AND EXISTS (SELECT 1 FROM blur_requests WHERE id = ?3)`,
		).bind(kind, subject, id, now),
	]);
	startedAgain(env, results[1]);
	const [heard, stored, counted] = results.slice(made.length);
	const told = heard!.meta.changes || stored!.meta.changes;
	if (!told && !counted!.meta.changes) {
		const why = await db.prepare(
			'SELECT EXISTS (SELECT 1 FROM blur_requests r JOIN blur_cases c ON c.id = r.case_id WHERE c.kind = ?1 AND c.subject = ?2 AND r.source = ?3 AND r.user_id = ?4 AND r.want = ?5) AS before, (SELECT COUNT(*) FROM blur_requests WHERE user_id = ?4 AND created_at > ?6) AS today',
		).bind(kind, subject, found.source, userId, want, now - DAY_MS).first<{ before: number; today: number }>();
		if (!why?.before && (why?.today ?? 0) >= REQUESTS_A_DAY) throw new CorrectionError('too_many');
	}
	return { result: told ? 'stored' : 'joined' };
}

/** blurred: they may ask. asked: somebody is to look at it. kept: it was looked at, and stays blurred */
export type OwnerState = 'blurred' | 'asked' | 'corrected' | 'kept';
/** How long an owner is told that a picture was corrected */
export const CORRECTED_SHOWN_MS = 14 * DAY_MS;

/** What is said under a person's own picture. Null: nothing, as it is not theirs or not blurred. */
export async function ownerState(env: CorrectionsEnv, path: string, userId: string, now = Date.now()): Promise<OwnerState | null> {
	// First whose it is: most work is done for nobody else
	if (!(await pictureOwners(env, path)).owners.includes(userId)) return null;
	const found = await findSubject(env, 'picture', path);
	if (!found) return null;
	const before = await caseOf(env.SEARCH_DB!, 'picture', path);
	const one = before?.source === found.source ? before : null;
	const asks = one && (await ownerAsks(env, one, userId));
	const untold = !!one && isUntold(one, asks);
	if (found.picture!.state !== 'women') return found.picture!.state === 'none' && one && !untold && askedBefore(one, asks) && one.decision === 'show' && now - one.decidedAt! < CORRECTED_SHOWN_MS ? 'corrected' : null;
	// One that is to be shown, and is not yet, is still being corrected
	if (one && (untold || (asks?.at && one.decision === 'show') || ownerWaits(one, asks))) return 'asked';
	return one && ownerWasHeard(one, asks) ? 'kept' : 'blurred';
}

/** What plays: while another encode is made, the one before */
const encodeOf = ({ video }: Subject) => (video ? finishedEncode(video as never)?.result : undefined);
/** How long the video is */
const lengthOf = (found: Subject): number | undefined => {
	const seconds = encodeOf(found)?.durationSeconds;
	return seconds ? Math.ceil(seconds * 1000) : undefined;
};

/** The case of any picture or video, for somebody on the team who found a mistake without being asked. One that was not checked is checked next. */
export async function caseFor(env: CorrectionsEnv, kind: Kind, subject: string, now = Date.now()): Promise<string> {
	const found = await readSubject(env, kind, subject);
	if (!found) throw new CorrectionError('not_found');
	if ((await blurWomenOn(env)) && (await checkOf(env, found, now)) === 'waiting') throw new CorrectionError('not_checked');
	startedAgain(env, (await env.SEARCH_DB!.batch(caseStatements(env.SEARCH_DB!, kind, subject, found, now)))[1]);
	const one = await caseOf(env.SEARCH_DB!, kind, subject);
	if (!one) throw new CorrectionError('not_found');
	return one.id;
}

/** The case with its file as both are now: it follows a new file or encode. */
async function current(env: CorrectionsEnv, id: string, now: number): Promise<{ one: Case; found: Subject }> {
	const one = await readCase(env, id);
	const found = one && (await readSubject(env, one.kind, one.subject));
	if (!one || !found) throw new CorrectionError('not_found');
	if (one.source === found.source && one.ofRev === found.rev) return { one, found };
	startedAgain(env, (await env.SEARCH_DB!.batch(caseStatements(env.SEARCH_DB!, one.kind, one.subject, found, now)))[1]);
	const again = await readCase(env, id);
	if (!again) throw new CorrectionError('not_found');
	return { one: again, found };
}

/** Everybody who has to do with the file may not look or decide. */
async function forActor(env: CorrectionsEnv, id: string, actorId: string, now: number): Promise<{ one: Case; found: Subject }> {
	const both = await current(env, id, now);
	const asked = await env.SEARCH_DB!.prepare('SELECT 1 AS x FROM blur_requests WHERE case_id = ? AND user_id = ?').bind(id, actorId).first();
	if (asked || both.found.owners.includes(actorId) || both.found.involved(actorId)) throw new CorrectionError('own');
	return both;
}

/**
 * How far the check of a video is; of a picture it is done. One that waits is the next one now, and nobody decides before it. One that was
 * given up (`failed`, or `long`: too long for the limit) is paid for again only when somebody asks for that (recheckVideos).
 */
async function checkOf(env: CorrectionsEnv, { video }: Subject, now: number): Promise<'done' | 'waiting' | 'failed' | 'long'> {
	if (!video || resultOf(video) === 'none') return 'done';
	// Also one whose version was made of marks alone, or whose women were found and not placed
	const given = await checkGivenUp(env as never, video as never);
	if (given) return given;
	if (resultOf(video)) return 'done';
	await checkFirst(env as never, video.id, now);
	return 'waiting';
}

/** Tells two files apart without naming either: a folder's name is an address of the clear version */
const nameless = async (text: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** What the team sees of a case: no name of who asked, but whether it was the owner. `file` changes with another file, `encode` also with another encode of it. `check`: of a video, how far that is (checkOf); while it waits nobody decides. */
export async function readCorrection(env: CorrectionsEnv, id: string, now = Date.now()) {
	const { one, found } = await current(env, id, now);
	const db = env.SEARCH_DB!;
	const check = (await blurWomenOn(env))
		? await checkOf(env, found, now).catch((error: unknown) => {
			logger.warn('[BlurCorrections] The check can not be put first', { id, error: message(error) });
			return 'waiting' as const;
		})
		: !found.video || resultOf(found.video) ? 'done' : 'waiting';
	const [asked, log] = await Promise.all([
		db.prepare('SELECT want, owner, created_at AS at, at_ms AS atMs FROM blur_requests WHERE case_id = ? AND source = ? AND round >= 0 ORDER BY created_at').bind(id, one.source).all<{ want: Want; owner: number; at: number; atMs: number | null }>(),
		db.prepare('SELECT action, actor_id AS actorId, at, detail_json AS detail FROM blur_case_log WHERE case_id = ? ORDER BY at, rowid').bind(id).all<{ action: string; actorId: string; at: number; detail: string | null }>(),
	]);
	const { kind, subject, status, waitingSince, decision, decidedBy, decidedAt, apply, version } = one;
	const state = stateOf(one, found);
	const decided = ('people' in state && state.people) || NOTHING;
	const places = found.video && (await placesOfVideo(env as never, found.video as never).catch((error: unknown) => {
		logger.warn('[BlurCorrections] The people of a video can not be listed', { id, error: message(error) });
		return null;
	}));
	const shown = found.picture ? found.picture.state : blurPlay(found.video!).play;
	const [file, encode] = await Promise.all([one.source, `${one.source} ${one.ofRev}`].map(nameless));
	return { id, file, encode, kind, subject, status, waitingSince, decision, decidedBy, decidedAt, applied: apply === 'waits' && places?.failed ? ('failed' as const) : apply, tellsOwner: one.tellAt !== null, version, shown, requests: (asked.results ?? []).map((r) => ({ ...r, owner: !!r.owner })), log: (log.results ?? []).map(({ detail, ...line }) => ({ ...line, ...(detail ? (JSON.parse(detail) as Pick<People, 'people' | 'marks'>) : {}) })),
		...(found.video ? { video: { check, failed: !!places?.failed, people: places ? peopleOf(places.found, decided) : [], marks: decided.marks, marginMs: MARK_MARGIN_MS } } : {}) };
}

/** What the database knows to be held, of a video or picture in this column. The rest is left out after it was read (readSubject) */
export const videoNotHeld = (id: string) => `(NOT EXISTS (SELECT 1 FROM content_ownership o WHERE o.kind = 'video' AND o.id = ${id} AND o.is_deleted = 1) AND NOT ${underTakedown("'video'", id)})`;
export const pictureNotHeld = (path: string) => `(NOT EXISTS (SELECT 1 FROM image_owners i WHERE i.path = ${path} AND (${underTakedown("'user'", 'i.owner_id')} OR ${underTakedown("'channel'", 'i.channel_id')})) AND NOT ${pictureNamedByCase(path)} AND ${videoNotHeld(coveredVideo(path))})`;
/** Of a case `b` */
export const NOT_HELD = `CASE b.kind WHEN 'video' THEN ${videoNotHeld('b.subject')} ELSE ${pictureNotHeld('b.subject')} END`;
/** What a review of a picture can name it by: its kind, and the account or channel it is of */
const OWNER_KEY = "i.kind || ':' || CASE WHEN i.kind LIKE 'profile%' THEN i.owner_id ELSE i.channel_id END";
/**
 * This file is not one of those in `param`, a JSON array: what admin-api says is closed to who asks (admin-api lib/review/blurred-files.ts).
 * It is left out here, before the pages and the numbers are made, so that neither tells of it.
 */
export const notAmong = (param: string, kind: string, subject: string) => {
	const among = (key: string) => `${key} IN (SELECT value FROM json_each(${param}))`;
	return `CASE ${kind} WHEN 'video' THEN NOT ${among(`'video:' || ${subject}`)} ELSE NOT COALESCE(${among(`'video:' || ${coveredVideo(subject)}`)}, 0) AND NOT EXISTS (SELECT 1 FROM image_owners i WHERE i.path = ${subject} AND ${among(OWNER_KEY)}) END`;
};
/** What reviews can name this file, or the one of this case, by. */
export async function reviewedAs(env: CorrectionsEnv, of: { id: string } | { kind: Kind; subject: string }): Promise<{ kind: Kind; subject: string; about: string[] }> {
	const file = 'id' in of ? await readCase(env, of.id) : of;
	if (!file) throw new CorrectionError('not_found');
	const { kind, subject } = file;
	const video = kind === 'video' ? subject : videoOfPicture(subject);
	const owner = kind === 'picture' ? await env.SEARCH_DB!.prepare(`SELECT ${OWNER_KEY} AS about FROM image_owners i WHERE i.path = ?`).bind(subject).first<{ about: string | null }>() : null;
	return { kind, subject, about: [...(video ? [`video:${video}`] : []), ...(owner?.about ? [owner.about] : [])] };
}
/** So often it reads on for a page that is not full yet */
const LIST_ROUNDS = 4;

/** Oldest request first; what was decided, newest first. What is gone, in the trash or under a takedown is left out, and takes no place of another one. `withheld`: something was left out that only its record told, so the page has fewer than its number says. */
export async function listCorrections(env: CorrectionsEnv, status: 'open' | 'decided', cursor?: { at: number; id: string }, limit = PAGE, without: readonly string[] = []) {
	const db = env.SEARCH_DB!;
	const [at, order, past] = status === 'open' ? ['rank', 'ASC', '>'] : ['decided_at', 'DESC', '<'];
	const said = (want: Want) => `(SELECT COUNT(*) FROM blur_requests r WHERE r.case_id = b.id AND r.source = b.source AND r.round >= 0 AND r.want = '${want}') AS ${want}`;
	type Row = { id: string; kind: Kind; subject: string; at: number; waitingSince: number | null; decidedAt: number | null; decision: Decision | null; version: number; show: number; blur: number; blurAtMs: number | null; byOwner: number | null; applied: Case['apply'] | 'failed'; tellsOwner: number };
	const items: Row[] = [];
	let from = cursor;
	let withheld = false;
	for (let round = 0; round < LIST_ROUNDS; round++) {
		const { results } = await db.prepare(
			`SELECT id, kind, subject, ${at} AS at, waiting_since AS waitingSince, decided_at AS decidedAt, decision, version, ${said('show')}, ${said('blur')}, (SELECT MIN(r.at_ms) FROM blur_requests r WHERE r.case_id = b.id AND r.source = b.source AND r.round >= 0 AND r.want = 'blur') AS blurAtMs, tell_at IS NOT NULL AS tellsOwner,
				CASE WHEN apply = 'waits' AND EXISTS (SELECT 1 FROM video_blur v WHERE b.kind = 'video' AND v.video_id = b.subject AND v.source = b.source AND v.state = 'failed') THEN 'failed' ELSE apply END AS applied,
				(SELECT MAX(owner) FROM blur_requests r WHERE r.case_id = b.id AND r.source = b.source AND r.round >= 0 AND r.want = 'show') AS byOwner
				FROM blur_cases b WHERE status = ?1 AND (?2 IS NULL OR (${at}, id) ${past} (?2, ?3)) AND ${NOT_HELD} AND ${notAmong('?4', 'b.kind', 'b.subject')} ORDER BY ${at} ${order}, id ${order} LIMIT ${limit + 1}`,
		).bind(status, from?.at ?? null, from?.id ?? null, JSON.stringify(without)).all<Row>();
		const rows = results ?? [];
		const page = rows.slice(0, limit - items.length);
		const there = await Promise.all(page.map((row) => readSubject(env, row.kind, row.subject)));
		items.push(...page.filter((_, i) => there[i]));
		withheld ||= there.some((one) => !one);
		const last = page[page.length - 1];
		from = rows.length > page.length && last ? { at: last.at, id: last.id } : undefined;
		if (!from || items.length >= limit) break;
	}
	return { items: items.map(({ at: _at, byOwner, tellsOwner, ...row }) => ({ ...row, byOwner: !!byOwner, tellsOwner: !!tellsOwner })), next: from ?? null, withheld };
}

/** Written down before the clear picture is given out. */
export async function recordLook(env: CorrectionsEnv, id: string, actorId: string, now = Date.now()): Promise<{ picture?: PictureBlur; video?: Video }> {
	const { found } = await forActor(env, id, actorId, now);
	await env.SEARCH_DB!.prepare("INSERT INTO blur_case_log (id, case_id, action, actor_id, at) VALUES (?, ?, 'looked', ?, ?)").bind(crypto.randomUUID(), id, actorId, now).run();
	return { picture: found.picture, video: found.video };
}

/** What the file is, or is about to be, with what was decided about single people and places. */
function stateOf(one: Case, found: Subject): Target {
	const target = one.targetJson ? (JSON.parse(one.targetJson) as Target) : null;
	if (target && (one.apply === 'due' || one.apply === 'waits')) return target;
	return target && 'people' in target && target.people ? { ...found.now, people: target.people } as Target : found.now;
}

/** The same things in the same order, however they were sent */
const inOrder = (a: object, b: object): number => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);

/** What is to be blurred in a video from now on. What was decided about a person before stays, but for what is said anew. */
async function videoDecision(env: CorrectionsEnv, one: Case, found: Subject, people: People, alone: boolean): Promise<Target> {
	const places = (await placesOfVideo(env as never, found.video! as never))?.found ?? { tracks: [] };
	const state = stateOf(one, found);
	const before = ('people' in state && state.people) || NOTHING;
	const length = lengthOf(found) ?? Infinity;
	if (people.people.some(({ n }) => !places.tracks[n - 1])) throw new CorrectionError('nothing_to_correct');
	if (people.marks.some(({ fromMs }) => fromMs >= length)) throw new CorrectionError('past_end');
	const decided: VideoDecision = {
		...(before.all ? { all: true as const } : {}),
		people: thatFits([...saidOfOthers(places, before.people, new Set(people.people.map(({ n }) => n))), ...people.people.map(({ n, show }) => saidOf(places.tracks[n - 1]!, show, places.tracks.filter((_, i) => i !== n - 1)))]).sort(inOrder),
		marks: people.marks.map((mark) => ({ ...mark, toMs: Math.min(mark.toMs, length) })).sort(inOrder),
	};
	if (!alone && JSON.stringify(decided) === JSON.stringify(before)) throw new CorrectionError('nothing_to_correct');
	const shape = encodeOf(found)?.rungs?.at(-1) ?? { width: 16, height: 9 };
	if (coveredBy(decided.marks, shape) > MARK_PART) throw new CorrectionError('too_large');
	// The version made for her is then taken, also where the check had found no woman
	if (!blursAnybody(decidedPlaces(places, decided))) return { video: 'none', people: decided };
	return { video: 'women', people: decided, ...(resultOf(found.video!) === 'women' ? {} : { clear: true as const }) };
}

/** What a decision makes of the file. */
function targetOf(one: Case, found: Subject, decision: 'keep' | 'show' | 'blur'): Target {
	const now = stateOf(one, found);
	if (found.picture) {
		if (found.picture.state === 'waiting') throw new CorrectionError('nothing_to_correct');
		return decision === 'keep' ? now : { picture: decision === 'show' ? 'none' : 'women' };
	}
	return decision === 'keep' ? now : { video: 'none', people: EVERYBODY_SHOWN };
}

/** `version`: what the person saw; somebody else's decision in between refuses this one. */
export async function decideCorrection(env: CorrectionsEnv, { id, actorId, decision, version, people }: { id: string; actorId: string; decision: Decision; version: number; people?: People }, now = Date.now()) {
	await mustBeOn(env);
	const { one, found } = await forActor(env, id, actorId, now);
	if (one.version !== version) throw new CorrectionError('changed');
	// Else what was reported would be closed before anybody could mark it
	const check = await checkOf(env, found, now);
	if (check === 'waiting') throw new CorrectionError('not_checked');
	// Its women were found and not placed, and the check that the decision before this one ordered came to nothing
	const alone = check !== 'done' && !!found.video && resultOf(found.video) === 'women' && one.apply === 'due';
	const single = decision === 'people' && people;
	if (decision === 'blur' && found.video) throw new CorrectionError('no_place');
	if (decision === 'people' && !(single && found.video)) throw new CorrectionError('nothing_to_correct');
	const decided = single ? await videoDecision(env, one, found, single, alone) : targetOf(one, found, decision as 'keep' | 'show' | 'blur');
	const target: Target = alone && 'video' in decided ? { ...decided, alone } : decided;
	const shownOf = 'people' in target && single ? target.people : undefined;
	const tell = tellOf(one);
	// Of more decisions before the owner is told, what all of them say together
	const seen = tell.seen ?? shownIn(stateOf(one, found));
	const shown = 'picture' in target ? target.picture !== 'women' : target.video ? target.video === 'none' : blurPlay(found.video!).play === 'clear';
	const tellsOwner = (await toTell(env, one, found, target, shown ? 'shown' : showsNew(target, seen) ? 'partly' : 'kept', now)).length > 0;
	const db = env.SEARCH_DB!;
	// An owner who was heard may ask once more when it is blurred after somebody else's report. One that is blurred already stays as it is
	const strangers = "EXISTS (SELECT 1 FROM blur_requests r WHERE r.case_id = ?1 AND r.source = blur_cases.source AND r.round >= 0 AND r.want = 'blur' AND r.owner = 0)";
	const [written] = await db.batch([
		db.prepare(
			`UPDATE blur_cases SET status = 'decided', waiting_since = NULL, rank = NULL, decision = ?3, decided_by = ?4, decided_at = ?5, decided_version = version + 1, decisions = decisions + 1, undo_json = ?6, target_json = ?7, apply = 'due', tries = 0, next_at = ?8, tell_at = ?10, tell_json = ?11,
				appeal = CASE WHEN ?3 = 'show' THEN 0 WHEN appeal THEN 1 WHEN ?3 = 'blur' AND ?9 <> 'women' AND ${strangers} THEN 1 ELSE 0 END, version = version + 1, updated_at = ?5
				WHERE id = ?1 AND version = ?2 AND (?9 IS NULL OR EXISTS (SELECT 1 FROM ${PICTURE_BLUR_TABLE} WHERE clear_rev = blur_cases.of_rev AND state = ?9))`,
			// The picture as it was read: an answer of the check in between refuses this one
		).bind(id, version, decision, actorId, now, JSON.stringify({ ...stateOf(one, found), appeal: one.appeal }), JSON.stringify(target), now + LEASE_MS, found.picture?.state ?? null, tellsOwner ? now + TELL_MS : null, JSON.stringify({ ...(tellsOwner || one.tellAt !== null ? { seen } : {}), ...(tell.told ? { told: tell.told } : {}) })),
		logOf(env, id, decision, actorId, now, version + 1, single && shownOf ? { people: single.people, marks: shownOf.marks } : undefined),
	]);
	if (!written!.meta.changes) throw new CorrectionError('changed');
	noticeIsOver(env, id);
	return { version: version + 1, applied: await applyCase(env, id, now, true), undoUntil: now + UNDO_MS, tellsOwner };
}

/** Within UNDO_MS, by anybody who may decide: the file becomes what it was, and the requests wait again. */
export async function undoDecision(env: CorrectionsEnv, { id, actorId, version }: { id: string; actorId: string; version: number }, now = Date.now()) {
	await mustBeOn(env);
	const { one, found } = await forActor(env, id, actorId, now);
	// A request since then changed the version, not the decision
	if (!one.undoJson || !one.decidedVersion || version < one.decidedVersion || version > one.version) throw new CorrectionError('changed');
	if (now - (one.decidedAt ?? 0) > UNDO_MS) throw new CorrectionError('too_late');
	// Back to an earlier decision about single people: whom a check found since then is blurred beside them
	let before = JSON.parse(one.undoJson) as Target;
	if ('video' in before && before.people && found.video) {
		const places = (await placesOfVideo(env as never, found.video as never))?.found;
		const more = before.video === 'none' && !!places && blursAnybody(decidedPlaces(places, before.people));
		if (more) before = { ...before, video: 'women', clear: true };
	}
	const db = env.SEARCH_DB!;
	const [written] = await db.batch([
		db.prepare(
			`UPDATE blur_cases SET status = CASE WHEN EXISTS (SELECT 1 FROM blur_requests r WHERE r.case_id = ?1 AND r.source = blur_cases.source AND r.round >= 0) THEN 'open' ELSE 'idle' END, waiting_since = COALESCE(waiting_since, ?3), rank = COALESCE(rank, ?3), decision = NULL, decided_by = NULL, decided_at = NULL, decided_version = NULL, appeal = COALESCE(json_extract(undo_json, '$.appeal'), 0),
				decisions = decisions - 1, target_json = ?5, undo_json = NULL, tell_at = NULL, tell_json = json_remove(tell_json, '$.failed'), apply = 'due', tries = 0, next_at = ?4, version = version + 1, updated_at = ?3 WHERE id = ?1 AND version = ?2 AND undo_json IS NOT NULL`,
		).bind(id, one.version, now, now + LEASE_MS, JSON.stringify(before)),
		logOf(env, id, 'undone', actorId, now, one.version + 1),
	]);
	if (!written!.meta.changes) throw new CorrectionError('changed');
	noticeIsOver(env, id);
	return { version: one.version + 1, applied: await applyCase(env, id, now, true) };
}

/** Only if the change beside it was made: the case has the version that the change gave it. */
const logOf = (env: CorrectionsEnv, id: string, action: Decision | 'undone', actorId: string, now: number, version: number, detail?: object) =>
	env.SEARCH_DB!.prepare('INSERT INTO blur_case_log (id, case_id, action, actor_id, at, detail_json) SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE changes() > 0 AND EXISTS (SELECT 1 FROM blur_cases WHERE id = ?2 AND version = ?7)').bind(crypto.randomUUID(), id, action, actorId, now, detail ? JSON.stringify(detail) : null, version);

/**
 * Carries out what is due. Never throws: what fails is tried again by the cron, after 2 minutes, then 4, up to an hour.
 * Whoever holds the claim does it alone. What was decided meanwhile is carried out after it, by the same one: `due` is the
 * answer to who decided it.
 */
async function applyCase(env: CorrectionsEnv, id: string, start: number, byPerson = false): Promise<Case['apply']> {
	const db = env.SEARCH_DB!;
	const clock = clockFrom(start);
	for (let round = 0; round < 5; round++) {
		const now = clock();
		const token = crypto.randomUUID();
		// Counted before the work: one that dies at it does not stay the first in the queue for ever
		await db.prepare(`UPDATE blur_cases SET claim = ?2, claim_until = ?3, tries = tries + 1, next_at = ?4 + MIN(60, 1 << MIN(tries + 1, 6)) * ${MINUTE_MS} WHERE id = ?1 AND apply = 'due' AND (claim IS NULL OR claim_until <= ?4)`).bind(id, token, now + LEASE_MS, now).run();
		const one = await readCase(env, id);
		if (!one) return 'moot';
		if (one.claim !== token || !one.targetJson) return one.apply;
		let end: Case['apply'] = 'due';
		let waits = false;
		try {
			end = await carryOut(env, one, JSON.parse(one.targetJson) as Target, now, byPerson);
		} catch (error) {
			waits = error instanceof NotNow;
			if (!waits) logger.warn('[BlurCorrections] A decision is still to carry out', { id, tries: one.tries, error: message(error) });
		}
		const mine = 'id = ?1 AND claim = ?2';
		const [ended, released] = await db.batch([
			end === 'due'
				? db.prepare(`UPDATE blur_cases SET claim = NULL, tries = CASE WHEN ?4 THEN 0 ELSE tries END, next_at = CASE WHEN ?4 THEN ?5 ELSE next_at END WHERE ${mine} AND version = ?3`).bind(id, token, one.version, waits ? 1 : 0, clock() + HOUR_MS)
				: db.prepare(`UPDATE blur_cases SET claim = NULL, tries = 0, apply = ?4 WHERE ${mine} AND version = ?3`).bind(id, token, one.version, end),
			db.prepare(`UPDATE blur_cases SET claim = NULL WHERE ${mine}`).bind(id, token),
			// It took longer than its claim, and another one was at work: what this one wrote last may be the older decision
			db.prepare("UPDATE blur_cases SET apply = 'due', next_at = ?3 WHERE id = ?1 AND claim IS NOT ?2 AND changes() = 0 AND apply IN ('done', 'waits') AND version <> ?4").bind(id, token, clock(), one.version),
		]);
		if (ended!.meta.changes) return end;
		if (!released!.meta.changes) return 'due';
	}
	return 'due';
}

/** Right before anything is done: is it still allowed? */
async function carryOut(env: CorrectionsEnv, one: Case, target: Target, now: number, byPerson: boolean): Promise<Case['apply']> {
	const found = await findSubject(env, one.kind, one.subject);
	if (!found) return 'moot';
	if (found.held || !(await blurWomenOn(env))) throw new NotNow();
	if ('picture' in target) return (await setPictureState(env, one, one.ofRev, target.picture, now)) ? 'done' : 'moot';
	// Back to before the marks that the version was made of, without a check: it goes with them
	const drop = target.people ? null : await versionOfMarks(env as never, one.subject, one.source);
	if (!(await setVideo(env, one, target.clear ? 'as it is' : target.video, drop))) return 'moot';
	const end = await versionForDecision(env as never, one.subject, one.source, target.video, target.people ?? null, now, { byPerson, alone: target.alone });
	if (end === 'later') throw new NotNow();
	// The version it has fits already
	if (end === 'done' && target.clear && !(await setVideo(env, one, target.video))) return 'moot';
	return end;
}

/** The record's write moves the files and the index after it (r2-delivery.ts onVideoWritten). False: the video is gone or has another file. */
async function setVideo(env: CorrectionsEnv, one: Case, result: Result | 'as it is', drop: string | null = null): Promise<boolean> {
	const end = await writeAnswer(env.videos!, one.subject, { of: one.ofRev, result, version: one.version, drop });
	if (end === 'held') throw new NotNow();
	if (end === 'older') throw new Error('A newer decision is there already');
	if (drop && end === 'written') await videosOf(env).getObject(one.subject).then((video) => video && followUpRenditions(env as never, video as never));
	return end === 'written';
}

/** What a person decided about a video, which counts more than a check. Null: nobody did */
const decidedTarget = (one: Case | null): { video: Result; people?: VideoDecision; clear?: true } | null => {
	const target = one?.decisions && one.targetJson ? (JSON.parse(one.targetJson) as { video: Result; people?: VideoDecision; clear?: true }) : null;
	return target?.video ? target : null;
};
/** Only people were shown, one by one, and nobody was left: that says nothing about others whom a new check finds */
const onlyPeople = (target: ReturnType<typeof decidedTarget>): boolean => target?.video === 'none' && !!target.people && !target.people.all;

/** For a check of this content: what was decided about single people and places, and whether nobody is to be blurred whatever it finds. */
export async function decidedAbout(env: CorrectionsEnv, videoId: string, source: string): Promise<{ people: VideoDecision | null; shown: boolean }> {
	const one = await caseOf(env.SEARCH_DB!, 'video', videoId);
	const target = one?.source === source ? decidedTarget(one) : null;
	return { people: target?.people ?? null, shown: target?.video === 'none' && !onlyPeople(target) };
}

/**
 * The only way for a check to put its answer on a video: `of` is the encode it looked at, with the version made of it. A
 * decision about the same content stays. `other`: the video is gone or has another encode by now. `held`: nothing may be changed now.
 * `made`: only the version is new, which this job made of an earlier answer or of a decision. `found`: what the check found, where `result`
 * is what is left of it after a decision: the undo goes back to that.
 */
export async function saveVideoCheck(env: CorrectionsEnv, videoId: string, { of, result, ...versions }: Pick<WomenBlur, 'of' | 'result' | 'blurred'>, now = Date.now(), { made, found = result }: { made?: string; found?: Result } = {}): Promise<'written' | 'other' | 'held'> {
	const db = env.SEARCH_DB!;
	for (let round = 0; round < 5; round++) {
		const video = await videosOf(env).getObject(videoId);
		if (!video) return 'other';
		if (isHeld(video) || (await isUnderTakedown(db, [{ kind: 'video', id: videoId }]))) return 'held';
		const source = contentOf(video);
		// About other content: it starts again
		startedAgain(env, (await db.batch(caseStatements(db, 'video', videoId, { source, rev: of }, now).slice(1, 2)))[0]);
		const one = await caseOf(db, 'video', videoId);
		const decided = decidedTarget(one);
		// Somebody is blurred beside what was decided about single people. What plays stays until that version is there
		const more = !made && result === 'women' && !!decided?.people && (decided.video !== 'none' || onlyPeople(decided));
		const waits = more || (!made && !!decided?.clear);
		const said = waits && video.womenBlur?.result !== 'women' ? 'none' : onlyPeople(decided) ? (result ?? video.womenBlur?.result ?? 'none') : decided?.video;
		const end = await writeAnswer(env.videos!, videoId, { of, result: said ?? result ?? null, version: one?.version ?? 0, versions, decided: !!decided });
		if (end === 'other' || end === 'held') return end;
		// The files of a version that was replaced go after their time
		if (end === 'written' && versions) await videosOf(env).getObject(videoId).then((video) => video && followUpRenditions(env as never, video as never));
		if (end === 'older') continue;
		if (!one) {
			if (!(await caseOf(db, 'video', videoId))) return 'written';
			continue;
		}
		// The undo of the only decision goes back to the check, and so to its newest answer. One that failed has none, and a version that was made is no answer.
		// An order about single people is carried out also when an answer comes before it, and is done with its own version: a newer one may be ordered by now
		const kept = await db.prepare(
			`UPDATE blur_cases SET of_rev = ?3, undo_json = CASE WHEN ?6 THEN undo_json WHEN of_rev <> ?3 THEN NULL WHEN json_extract(?4, '$.video') IS NOT NULL AND (decisions = 1 OR json_extract(undo_json, '$.video') IS NULL) THEN json_set(undo_json, '$.video', json_extract(?4, '$.video')) ELSE undo_json END, apply = CASE WHEN (apply = 'due' AND json_extract(target_json, '$.people') IS NULL) OR (apply = 'waits' AND ?6 AND EXISTS (SELECT 1 FROM video_blur v WHERE v.video_id = blur_cases.subject AND v.job_id = ?9 AND v.state = 'making')) THEN 'done' WHEN ?7 AND apply = 'done' THEN 'waits' ELSE apply END,
				next_at = CASE WHEN apply = 'due' THEN MIN(next_at, ?5) ELSE next_at END, target_json = CASE WHEN ?7 THEN json_set(target_json, '$.video', 'women', '$.clear', json(?8)) ELSE target_json END, version = version + 1, updated_at = ?5
				WHERE id = ?1 AND version = ?2`,
		).bind(one.id, one.version, of, JSON.stringify({ video: found ?? null }), now, made ? 1 : 0, more ? 1 : 0, said === 'women' ? 'false' : 'true', made ?? null).run();
		// Asked or decided meanwhile: again, with that
		if (kept.meta.changes) return 'written';
	}
	throw new Error('The video is being decided about: try again');
}

/** Who is shown in a video, one by one */
const shownIn = (target: Target): string[] => ('people' in target ? (target.people?.people ?? []) : []).flatMap(({ show, track }) => (show ? [track ?? ''] : []));
const showsSome = (target: Target): boolean => shownIn(target).length > 0;
const showsNew = (target: Target, seen: string[] = []): boolean => shownIn(target).some((track) => !seen.includes(track));
const tellOf = (one: Case): Tell => (one.tellJson ? (JSON.parse(one.tellJson) as Tell) : {});
interface Listener {
	userId: string;
	/** They used the one more time to ask (`appeal`) */
	round: number;
}
/** Owners who said before this decision that somebody is blurred by mistake, and were not told the same since they said it */
async function toTell(env: CorrectionsEnv, one: Case, found: Subject, target: Target, what: Outcome, decidedAt: number): Promise<Listener[]> {
	const { results } = await env.SEARCH_DB!.prepare("SELECT user_id AS userId, MAX(created_at) AS at, MAX(round) AS round FROM blur_requests WHERE case_id = ? AND source = ? AND owner = 1 AND want = 'show' AND created_at <= ? GROUP BY user_id").bind(one.id, one.source, decidedAt).all<Listener & { at: number }>();
	const { told } = tellOf(one);
	// Who was told that some are shown is not told that all stayed as it was, while they are
	const same = told && (told.what === what || (told.what === 'partly' && what === 'kept' && showsSome(target)));
	return (results ?? []).filter(({ userId, at }) => found.owners.includes(userId) && (!same || at > told.at));
}

const PICTURE_KEYS = { shown: 'blurPictureShown', partly: 'blurPictureShown', kept: 'blurPictureKept' } as const;
const VIDEO_KEYS = { shown: 'blurVideoShown', partly: 'blurVideoPartly', kept: 'blurVideoKept' } as const;
/** Of who was told before that it, or some in it, is shown, and now is blurred, "it stays blurred" would not be true. */
function keyOf(one: Case, found: Subject, target: Target, what: Outcome, { round }: Listener) {
	const before = tellOf(one).told?.what;
	const again = what !== 'shown' && (before === 'shown' || (before === 'partly' && what === 'kept' && !showsSome(target)));
	if (found.video) return again ? 'blurVideoBlurred' : VIDEO_KEYS[what];
	return !again ? PICTURE_KEYS[what] : one.appeal && !round ? 'blurPictureBlurredAsk' : 'blurPictureBlurred';
}
/** Where the owner has the picture */
async function pictureLink(env: CorrectionsEnv, path: string): Promise<string> {
	const video = videoOfPicture(path);
	if (video) return (await videosOf(env).getObject(video)) ? `/studio/video/${video}/edit` : '/studio';
	const by = await lookupImageOwner(env.SEARCH_DB, path);
	if (!by?.channelId) return '/settings/public-profile';
	return by.kind === 'post_image' ? `/studio/${by.channelId}/content/posts` : `/studio/${by.channelId}/customisation/profile`;
}

const noticeItem = (id: string) => `blur-notice:${id}`;
/** What the team was told about the notice of this case, if anything, is no trouble any more */
const noticeIsOver = (env: CorrectionsEnv, id: string, ctx?: ExecutionContextLike) => resolveNeedsAction(env as ErrorReporterEnv, ctx, noticeItem(id));

/**
 * Tells the owner what the file is now, once it is what was decided. What fails is tried again in ten minutes, and the same notice is stored
 * once (dedupeKey). `waits`: nothing is wrong, but it can't be told yet. `askedFor`: by the team, so not only when it is its time.
 */
async function tellOwner(env: CorrectionsEnv, id: string, now: number, ctx?: ExecutionContextLike, askedFor = false): Promise<'done' | 'waits' | 'failed'> {
	const db = env.SEARCH_DB!;
	const one = await readCase(env, id);
	if (!one?.tellAt) return 'done';
	if (one.tellAt > now && !(askedFor && tellOf(one).failed)) return 'waits';
	const again = now + 10 * MINUTE_MS;
	const taken = await db.prepare('UPDATE blur_cases SET tell_at = ?3 WHERE id = ?1 AND tell_at = ?2 AND version = ?4').bind(id, one.tellAt, again, one.version).run();
	if (!taken.meta.changes) return 'waits';
	// A decision or undo meanwhile has a time of its own
	const end = async (tell: Tell) => {
		await db.prepare('UPDATE blur_cases SET tell_at = NULL, tell_json = ?3 WHERE id = ?1 AND tell_at = ?2').bind(id, again, JSON.stringify(tell)).run();
		noticeIsOver(env, id, ctx);
		return 'done' as const;
	};
	const { told, seen, failed = 0 } = tellOf(one);
	try {
		const found = await findSubject(env, one.kind, one.subject);
		// Gone, or another file, about which nobody asked
		if (!found || found.source !== one.source) return await end({});
		const play = found.video && blurPlay(found.video).play;
		if (found.held || play === 'wait') return 'waits';
		const target = JSON.parse(one.targetJson!) as Target;
		const what = (found.picture ? found.picture.state !== 'women' : play === 'clear') ? 'shown' : showsNew(target, seen) ? 'partly' : 'kept';
		const owners = await toTell(env, one, found, target, what, one.decidedAt!);
		const notice = {
			entityId: found.video ? one.subject : id, dedupeKey: `blur:${id}:${one.decidedVersion}`, createdAt: now,
			...(found.video ? { params: { videoTitle: String((found.video as { title?: string }).title ?? '').slice(0, 80) }, actionUrl: `/studio/video/${one.subject}/edit` } : { actionUrl: await pictureLink(env, one.subject) }),
		};
		for (const owner of owners) {
			if (!(await enqueueNotification(env, { ...notice, notificationId: crypto.randomUUID(), recipientUserId: owner.userId, notificationKey: keyOf(one, found, target, what, owner) }))) throw new Error('The message queue did not take the notice');
		}
		return await end(owners.length ? { told: { what, at: one.decidedAt! } } : { told });
	} catch (error) {
		logger.warn('[BlurCorrections] The owner is not told yet', { id, tries: failed + 1, error: message(error) });
		const counted = await db.prepare("UPDATE blur_cases SET tell_json = json_set(COALESCE(tell_json, '{}'), '$.failed', ?3) WHERE id = ?1 AND tell_at = ?2").bind(id, again, failed + 1).run();
		// Again after as many more: the report may be lost, or the item closed while it still fails. It is one item all the same
		if (counted.meta.changes && (failed + 1) % TELL_TRIES === 0) {
			reportNeedsAction('api-videos', env as ErrorReporterEnv, ctx, {
				key: noticeItem(id), source: 'queue', title: 'Blur decision not told to the owner', message: message(error), itemType: 'blur-case', itemId: id,
				retry: { kind: 'service', service: 'api-videos', path: '/internal/blur-corrections/notices/retry', body: { id } }, retryLabel: 'Send again',
			});
		}
		return 'failed';
	}
}

/** Every minute: owners whose decision can't be undone any more, and is carried out. While the switch is off they wait. Throws after the last one what could not even be counted. */
export async function tellOwners(env: CorrectionsEnv, now = Date.now(), ctx?: ExecutionContextLike): Promise<void> {
	if (!env.SEARCH_DB) return;
	const { results } = await env.SEARCH_DB.prepare(`SELECT id FROM blur_cases WHERE tell_at <= ? AND apply IN ('done', 'moot') ORDER BY tell_at LIMIT ${AT_ONCE}`).bind(now).all<{ id: string }>();
	if (!results?.length || !(await blurWomenOn(env))) return;
	const errors: unknown[] = [];
	for (const { id } of results) await tellOwner(env, id, now, ctx).catch((error: unknown) => errors.push(error));
	if (errors.length) throw errors[0];
}

/** "Send again" on the Errors page. */
export async function retryNotice(env: CorrectionsEnv, id: string, now = Date.now()): Promise<'done' | 'waits' | 'failed'> {
	await mustBeOn(env);
	const one = await readCase(env, id);
	// Erased with its file, or nobody is to be told any more: that is over as well
	if (!one?.tellAt) return 'done';
	return one.apply === 'done' || one.apply === 'moot' ? tellOwner(env, id, now, undefined, true) : 'waits';
}

/** Every minute: decisions that were not carried out to the end. None: one read of an empty index. */
export async function finishCorrections(env: CorrectionsEnv, now = Date.now()): Promise<{ done: number; left: number }> {
	const out = { done: 0, left: 0 };
	if (!env.SEARCH_DB) return out;
	const clock = clockFrom(now);
	const { results } = await env.SEARCH_DB.prepare(`SELECT id FROM blur_cases WHERE apply = 'due' AND next_at <= ? ORDER BY next_at LIMIT ${AT_ONCE}`).bind(now).all<{ id: string }>();
	for (const { id } of results ?? []) out[(await applyCase(env, id, clock())) === 'due' ? 'left' : 'done']++;
	return out;
}

/** Every minute while the switch is on: pictures that a person blurred and that are still grey, but for those nothing may be done to. */
export const finishGreyPictures = (env: CorrectionsEnv, now = Date.now()) => blurGreyPictures(env, async (path) => !!(await readSubject(env, 'picture', path)), now);

/**
 * An account is erased: what it asked for goes, and what it decided stays without its name. In a case that waits for a
 * decision its request stays as one of nobody, so that it is not forgotten.
 */
export async function eraseCorrectionsOf(db: D1Database, userId: string): Promise<number> {
	const [nobodys, requests] = await db.batch([
		db.prepare("UPDATE blur_requests SET user_id = ?2 || ':' || id, owner = 0 WHERE user_id = ?1 AND round >= 0 AND EXISTS (SELECT 1 FROM blur_cases c WHERE c.id = case_id AND c.status = 'open' AND c.source = blur_requests.source)").bind(userId, ERASED_USER_ID),
		db.prepare('DELETE FROM blur_requests WHERE user_id = ?').bind(userId),
		db.prepare('UPDATE blur_case_log SET actor_id = ?2 WHERE actor_id = ?1').bind(userId, ERASED_USER_ID),
		db.prepare('UPDATE blur_cases SET decided_by = ?2 WHERE decided_by = ?1').bind(userId, ERASED_USER_ID),
	]);
	return (nobodys!.meta.changes ?? 0) + (requests!.meta.changes ?? 0);
}

/** What an account asked for, for its copy of its data. */
export async function correctionsAskedBy(db: D1Database, userId: string): Promise<{ kind: Kind; subject: string; want: Want; atMs?: number; createdAt: string }[]> {
	const { results } = await db.prepare('SELECT c.kind, c.subject, r.want, r.created_at AS at, r.at_ms AS atMs FROM blur_requests r JOIN blur_cases c ON c.id = r.case_id WHERE r.user_id = ? ORDER BY r.created_at').bind(userId).all<{ kind: Kind; subject: string; want: Want; at: number; atMs: number | null }>();
	return (results ?? []).map(({ at, atMs, ...row }) => ({ ...row, ...(atMs === null ? {} : { atMs }), createdAt: new Date(at).toISOString() }));
}
