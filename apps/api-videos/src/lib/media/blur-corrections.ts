/**
 * When the check for women was wrong (docs/features/blur-women.md §Corrections): people say so, somebody on the team
 * decides, and the picture or video becomes what was decided. Whether the caller may ask or decide is checked by who calls
 * this, but for two things that only these tables know: how much one person may ask for, and that nobody decides about
 * their own.
 *
 * A decision is written down first and carried out after that (`apply`), each step of which can be done again: what stops
 * halfway is finished by the cron (finishCorrections).
 */
import { blurPlay, ERASED_USER_ID, PICTURE_BLUR_TABLE, type PictureBlur, type WomenBlur } from '@al-ummah/shared-types';
import { loadChannelRecord, ownerOfRecord } from '../channelAccess';
import { isUploadRow, lookupImageOwner } from '../csam/imageOwners';
import { logger } from '../logger';
import { isUnderTakedown } from '../privacy/erase-targets';
import R2Repository from '../r2Repo';
import { imagePathInRoot } from './imageFiles';
import { setPictureState, type CaseCopies, type PictureCheckEnv } from './picture-check';

export type CorrectionsEnv = PictureCheckEnv & { channels?: R2Bucket };
export type Kind = 'picture' | 'video';
export type Want = 'show' | 'blur';
/** keep: as it was before anybody asked. show: no woman is in it. blur: all of it. people: person by person, in a video */
export type Decision = 'keep' | 'show' | 'blur' | 'people';
export interface People {
	/** People the check found, by their number in it */
	people: { n: number; show: boolean }[];
	/** Somebody it missed: where in the picture, as parts of its width and height */
	missed: { atMs: number; box: [number, number, number, number] }[];
}

/** What one person may ask for in a day, for all pictures and videos together */
export const REQUESTS_A_DAY = 5;
/** Requests kept for one file. More say nothing new, and bring nothing back into the list */
export const REQUESTS_A_FILE = 20;
export const UNDO_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const MINUTE_MS = 60 * 1000;
const AT_ONCE = 10;
export const PAGE = 30;

export type CorrectionProblem = 'not_found' | 'nothing_to_correct' | 'not_owner' | 'already_decided' | 'too_many' | 'own' | 'changed' | 'too_late';
export class CorrectionError extends Error {
	constructor(readonly code: CorrectionProblem) {
		super(code);
	}
}

type Video = Parameters<typeof blurPlay>[0] & { id: string; userId?: string; channelId?: string; womenBlur?: Partial<WomenBlur> };
interface Case extends CaseCopies {
	kind: Kind;
	subject: string;
	ofRev: string;
	status: 'idle' | 'open' | 'decided';
	waitingSince: number | null;
	decision: Decision | null;
	decidedBy: string | null;
	decidedAt: number | null;
	decisions: number;
	veiled: number;
	reportedJson: string | null;
	undoJson: string | null;
	targetJson: string | null;
	apply: 'none' | 'due' | 'done' | 'waits' | 'moot';
	tries: number;
	version: number;
}
type Target = { picture: 'none' | 'women' | 'failed' } | { video: Partial<WomenBlur> | null; people?: People };
/** What the file is now, and who it belongs to */
interface Subject {
	rev: string;
	now: Target;
	owners: string[];
	video?: Video;
	picture?: PictureBlur;
}

const COLUMNS = `id, kind, subject, of_rev AS ofRev, status, waiting_since AS waitingSince, decision, decided_by AS decidedBy, decided_at AS decidedAt, decisions, veiled, reported_json AS reportedJson,
	undo_json AS undoJson, target_json AS targetJson, apply, tries, kept_rev AS keptRev, kept_ext AS keptExt, drop_rev AS dropRev, drop_ext AS dropExt, version`;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const videosOf = (env: CorrectionsEnv) => new R2Repository<Video>(env.videos!);
const readCase = (env: CorrectionsEnv, id: string) => env.SEARCH_DB!.prepare(`SELECT ${COLUMNS} FROM blur_cases WHERE id = ?`).bind(id).first<Case>();

/** The video with only its whole-picture blur. Null: it has none, and nothing of it would play. */
function veiledVersion(video: Video, of: string): Partial<WomenBlur> | null {
	const only = { of, ...(video.womenBlur?.veil ? { veil: video.womenBlur.veil } : {}) };
	return blurPlay({ ...video, womenBlur: only }).play === 'veil' ? only : null;
}

/** Null: not there, or a takedown is about it, of which nobody here is told. */
async function readSubject(env: CorrectionsEnv, kind: Kind, subject: string): Promise<Subject | null> {
	const db = env.SEARCH_DB!;
	if (kind === 'video') {
		const video = await videosOf(env).getObject(subject);
		const rev = video?.womenBlur?.of;
		if (!video || !rev || (video as { isDeleted?: boolean }).isDeleted || (video as { csamTakedown?: unknown }).csamTakedown || (await isUnderTakedown(db, [{ kind: 'video', id: subject }]))) return null;
		const owner = await ownerOfRecord(env as never, video);
		return { rev, now: { video: video.womenBlur ?? null }, owners: [owner, video.userId].filter((id): id is string => !!id), video };
	}
	const picture = await db.prepare(`SELECT path, state, clear, clear_rev AS clearRev, ext, shown_rev AS shownRev, shown_ext AS shownExt FROM ${PICTURE_BLUR_TABLE} WHERE path = ?`).bind(subject).first<PictureBlur>();
	if (!picture) return null;
	const by = await lookupImageOwner(db, subject);
	// A row that was guessed from a record proves nobody's (isUploadRow)
	const uploader = by?.ownerId && isUploadRow(by.createdAt) ? by.ownerId : null;
	const channel = by?.channelId ? await loadChannelRecord(env as never, by.channelId) : null;
	const folder = /^\/(?:pub\/thumbs|thumbnails)\/([^/]+)\//.exec(subject.startsWith('/pub/') ? subject : imagePathInRoot(subject))?.[1];
	const targets = [
		...(by?.ownerId ? [{ kind: 'user' as const, id: by.ownerId }] : []),
		...(by?.channelId ? [{ kind: 'channel' as const, id: by.channelId }] : []),
		...(folder ? [{ kind: 'video' as const, id: folder }] : []),
	];
	if (targets.length && (await isUnderTakedown(db, targets))) return null;
	const channelOwner = (channel as { userId?: string } | null)?.userId;
	return { rev: picture.clearRev, now: { picture: picture.state === 'waiting' ? 'failed' : picture.state }, owners: [uploader, channelOwner].filter((id): id is string => !!id), picture };
}

/** The case of this file, made when there is none. One that was about another file starts again. */
async function openCase(env: CorrectionsEnv, kind: Kind, subject: string, rev: string, now: number): Promise<Case> {
	const db = env.SEARCH_DB!;
	await db.batch([
		db.prepare('INSERT INTO blur_cases (id, kind, subject, of_rev, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5) ON CONFLICT (kind, subject) DO NOTHING').bind(crypto.randomUUID(), kind, subject, rev, now),
		db.prepare(
			`UPDATE blur_cases SET of_rev = ?3, status = 'idle', waiting_since = NULL, decision = NULL, decided_by = NULL, decided_at = NULL, decisions = 0, veiled = 0, reported_json = NULL, undo_json = NULL,
				target_json = NULL, apply = 'none', tries = 0, next_at = 0, version = version + 1, updated_at = ?4 WHERE kind = ?1 AND subject = ?2 AND of_rev <> ?3`,
		).bind(kind, subject, rev, now),
	]);
	const one = await db.prepare(`SELECT ${COLUMNS} FROM blur_cases WHERE kind = ? AND subject = ?`).bind(kind, subject).first<Case>();
	if (!one) throw new CorrectionError('not_found');
	return one;
}

/**
 * Somebody says the check was wrong. `joined`: they said so before, or enough others did. A woman who was missed in a video
 * is hidden at once, with the whole picture, but only the first time: once somebody has decided about this file, a request
 * only joins the list.
 */
export async function requestCorrection(env: CorrectionsEnv, { kind, subject, userId, want }: { kind: Kind; subject: string; userId: string; want: Want }, now = Date.now()): Promise<{ result: 'stored' | 'joined'; blurred: boolean }> {
	const db = env.SEARCH_DB!;
	const found = await readSubject(env, kind, subject);
	if (!found) throw new CorrectionError('not_found');
	const owner = found.owners.includes(userId);
	const play = found.video && blurPlay(found.video).play;
	const wrong = found.picture ? (want === 'show' ? found.picture.state === 'women' : found.picture.state === 'none') : want === 'show' ? play === 'blurred' : play === 'blurred' || play === 'clear';
	// A picture is shown to nobody but its owner, so nobody else can tell
	if (kind === 'picture' && want === 'show' && !owner) throw new CorrectionError('not_owner');
	if (!wrong) throw new CorrectionError('nothing_to_correct');
	const one = await openCase(env, kind, subject, found.rev, now);
	if (kind === 'picture' && want === 'show' && one.decisions > 0) throw new CorrectionError('already_decided');

	const id = crypto.randomUUID();
	const [stored] = await db.batch([
		// Both limits in the one statement, so that requests sent together can't pass them
		db.prepare(
			`INSERT INTO blur_requests (id, case_id, of_rev, user_id, want, owner, created_at)
				SELECT ?1, c.id, c.of_rev, ?3, ?4, ?5, ?6 FROM blur_cases c WHERE c.id = ?2 AND c.of_rev = ?7
					AND (SELECT COUNT(*) FROM blur_requests WHERE user_id = ?3 AND created_at > ?8) < ${REQUESTS_A_DAY}
					AND (SELECT COUNT(*) FROM blur_requests WHERE case_id = ?2 AND of_rev = ?7) < ${REQUESTS_A_FILE}
				ON CONFLICT DO NOTHING`,
		).bind(id, one.id, userId, want, owner ? 1 : 0, now, found.rev, now - DAY_MS),
		db.prepare(`UPDATE blur_cases SET waiting_since = CASE WHEN status = 'open' THEN waiting_since ELSE ?3 END, status = 'open', version = version + 1, updated_at = ?3 WHERE id = ?1 AND EXISTS (SELECT 1 FROM blur_requests WHERE id = ?2)`).bind(one.id, id, now),
	]);
	if (!stored!.meta.changes) {
		const why = await db.prepare(
			'SELECT EXISTS (SELECT 1 FROM blur_requests WHERE case_id = ?1 AND of_rev = ?2 AND user_id = ?3 AND want = ?4) AS before, (SELECT COUNT(*) FROM blur_requests WHERE user_id = ?3 AND created_at > ?5) AS today',
		).bind(one.id, found.rev, userId, want, now - DAY_MS).first<{ before: number; today: number }>();
		if (!why?.before && (why?.today ?? 0) >= REQUESTS_A_DAY) throw new CorrectionError('too_many');
		return { result: 'joined', blurred: false };
	}
	return { result: 'stored', blurred: want === 'blur' && !!found.video && (await veilUntilDecided(env, one.id, found.video, found.rev, now)) };
}

async function veilUntilDecided(env: CorrectionsEnv, id: string, video: Video, rev: string, now: number): Promise<boolean> {
	const veil = veiledVersion(video, rev);
	if (!veil) return false;
	const claimed = await env.SEARCH_DB!.prepare(
		`UPDATE blur_cases SET veiled = 1, reported_json = ?2, target_json = ?3, apply = 'due', tries = 0, next_at = ?4, version = version + 1, updated_at = ?4 WHERE id = ?1 AND of_rev = ?5 AND decisions = 0 AND veiled = 0 AND status = 'open'`,
	).bind(id, JSON.stringify({ video: video.womenBlur ?? null }), JSON.stringify({ video: veil }), now, rev).run();
	if (!claimed.meta.changes) return false;
	await applyCase(env, id, now);
	return true;
}

/** The case of any picture or video, for somebody on the team who found a mistake without being asked. */
export async function caseFor(env: CorrectionsEnv, kind: Kind, subject: string, now = Date.now()): Promise<string> {
	const found = await readSubject(env, kind, subject);
	if (!found) throw new CorrectionError('not_found');
	return (await openCase(env, kind, subject, found.rev, now)).id;
}

/** The case with its file as it is now. Everybody who has to do with it may not decide. */
async function forActor(env: CorrectionsEnv, id: string, actorId: string): Promise<{ one: Case; found: Subject }> {
	const one = await readCase(env, id);
	const found = one && (await readSubject(env, one.kind, one.subject));
	if (!one || !found) throw new CorrectionError('not_found');
	const asked = await env.SEARCH_DB!.prepare('SELECT 1 AS x FROM blur_requests WHERE case_id = ? AND user_id = ?').bind(id, actorId).first();
	if (asked || found.owners.includes(actorId)) throw new CorrectionError('own');
	return { one, found };
}

/** What the team sees of a case: no name of who asked, but whether it was the owner. */
export async function readCorrection(env: CorrectionsEnv, id: string) {
	const one = await readCase(env, id);
	const found = one && (await readSubject(env, one.kind, one.subject));
	if (!one || !found) throw new CorrectionError('not_found');
	const db = env.SEARCH_DB!;
	const [asked, log] = await Promise.all([
		db.prepare('SELECT want, owner, created_at AS at FROM blur_requests WHERE case_id = ? AND of_rev = ? ORDER BY created_at').bind(id, one.ofRev).all<{ want: Want; owner: number; at: number }>(),
		db.prepare('SELECT action, actor_id AS actorId, at FROM blur_case_log WHERE case_id = ? ORDER BY at, rowid').bind(id).all<{ action: string; actorId: string; at: number }>(),
	]);
	const { kind, subject, status, waitingSince, decision, decidedBy, decidedAt, veiled, apply, version } = one;
	const shown = found.picture ? found.picture.state : blurPlay(found.video!).play;
	return { id, kind, subject, status, waitingSince, decision, decidedBy, decidedAt, blurredUntilDecided: !!veiled && status === 'open', applied: apply, version, shown, requests: (asked.results ?? []).map((r) => ({ ...r, owner: !!r.owner })), log: log.results ?? [] };
}

/** Oldest request first; what was decided, newest first. */
export async function listCorrections(env: CorrectionsEnv, status: 'open' | 'decided', cursor?: { at: number; id: string }) {
	const db = env.SEARCH_DB!;
	const [at, order, past] = status === 'open' ? ['waiting_since', 'ASC', '>'] : ['decided_at', 'DESC', '<'];
	const { results } = await db.prepare(
		`SELECT id, kind, subject, ${at} AS at, decision, veiled, version, (SELECT COUNT(*) FROM blur_requests r WHERE r.case_id = c.id AND r.of_rev = c.of_rev AND r.want = 'show') AS show, (SELECT COUNT(*) FROM blur_requests r WHERE r.case_id = c.id AND r.of_rev = c.of_rev AND r.want = 'blur') AS blur,
			(SELECT MAX(owner) FROM blur_requests r WHERE r.case_id = c.id AND r.of_rev = c.of_rev) AS byOwner
			FROM blur_cases c WHERE status = ?1 AND (?2 IS NULL OR (${at}, id) ${past} (?2, ?3)) ORDER BY ${at} ${order}, id ${order} LIMIT ${PAGE + 1}`,
	).bind(status, cursor?.at ?? null, cursor?.id ?? null).all<{ id: string; kind: Kind; subject: string; at: number; decision: Decision | null; veiled: number; version: number; show: number; blur: number; byOwner: number | null }>();
	const page = (results ?? []).slice(0, PAGE);
	// What is gone, or under a takedown, is left out
	const there = await Promise.all(page.map((row) => readSubject(env, row.kind, row.subject)));
	const last = page[page.length - 1];
	return {
		items: page.filter((_, i) => there[i]).map(({ veiled, byOwner, ...row }) => ({ ...row, blurredUntilDecided: !!veiled && status === 'open', byOwner: !!byOwner })),
		next: (results ?? []).length > PAGE && last ? { at: last.at, id: last.id } : null,
	};
}

/** Written down before the clear picture is given out. */
export async function recordLook(env: CorrectionsEnv, id: string, actorId: string, now = Date.now()): Promise<{ picture?: PictureBlur; video?: Video }> {
	const { found } = await forActor(env, id, actorId);
	await env.SEARCH_DB!.prepare("INSERT INTO blur_case_log (id, case_id, action, actor_id, at) VALUES (?, ?, 'looked', ?, ?)").bind(crypto.randomUUID(), id, actorId, now).run();
	return { picture: found.picture, video: found.video };
}

/** What a decision makes of the file. `waits`: the new version of the video has to be made, and until then this is shown. */
function targetOf(one: Case, found: Subject, decision: Decision, people?: People): { target: Target; waits: boolean } {
	if (found.picture) {
		if (found.picture.state === 'waiting' || decision === 'people') throw new CorrectionError('nothing_to_correct');
		return { target: decision === 'keep' ? found.now : { picture: decision === 'show' ? 'none' : 'women' }, waits: false };
	}
	const video = found.video!;
	const before = one.veiled && one.reportedJson ? (JSON.parse(one.reportedJson) as Target) : found.now;
	if (decision === 'keep') return { target: before, waits: false };
	if (decision === 'show') return { target: { video: { of: found.rev, ...(video.womenBlur?.veil ? { veil: video.womenBlur.veil } : {}), result: 'none' } }, waits: false };
	// A person saw a woman who is not blurred. Without a blurred version nothing plays until one is made
	const hidden: Target = { video: veiledVersion(video, found.rev) ?? { of: found.rev } };
	if (decision === 'blur') return { target: hidden, waits: false };
	if (!people || !(people.people.length || people.missed.length)) throw new CorrectionError('nothing_to_correct');
	return { target: { ...(people.missed.length ? hidden : before), people } as Target, waits: true };
}

/** `version`: what the person saw; somebody else's decision in between refuses this one. */
export async function decideCorrection(env: CorrectionsEnv, { id, actorId, decision, version, people }: { id: string; actorId: string; decision: Decision; version: number; people?: People }, now = Date.now()) {
	const { one, found } = await forActor(env, id, actorId);
	if (one.version !== version || one.ofRev !== found.rev) throw new CorrectionError('changed');
	const { target } = targetOf(one, found, decision, people);
	const db = env.SEARCH_DB!;
	const [written] = await db.batch([
		db.prepare(
			`UPDATE blur_cases SET status = 'decided', waiting_since = NULL, decision = ?3, decided_by = ?4, decided_at = ?5, decisions = decisions + 1, undo_json = ?6, target_json = ?7, apply = 'due', tries = 0, next_at = ?5, version = version + 1, updated_at = ?5
				WHERE id = ?1 AND version = ?2`,
		).bind(id, version, decision, actorId, now, JSON.stringify(found.now), JSON.stringify(target)),
		logOf(env, id, decision, actorId, now, version + 1, people && { people: people.people.length, missed: people.missed.length }),
	]);
	if (!written!.meta.changes) throw new CorrectionError('changed');
	return { version: version + 1, applied: await applyCase(env, id, now), undoUntil: now + UNDO_MS };
}

/** Within UNDO_MS, by anybody who may decide: the file becomes what it was, and the requests wait again. */
export async function undoDecision(env: CorrectionsEnv, { id, actorId, version }: { id: string; actorId: string; version: number }, now = Date.now()) {
	const { one, found } = await forActor(env, id, actorId);
	if (one.version !== version || one.status !== 'decided' || one.ofRev !== found.rev || !one.undoJson) throw new CorrectionError('changed');
	if (now - (one.decidedAt ?? 0) > UNDO_MS) throw new CorrectionError('too_late');
	const db = env.SEARCH_DB!;
	const [written] = await db.batch([
		db.prepare(
			`UPDATE blur_cases SET status = CASE WHEN EXISTS (SELECT 1 FROM blur_requests r WHERE r.case_id = ?1 AND r.of_rev = blur_cases.of_rev) THEN 'open' ELSE 'idle' END, waiting_since = ?3, decision = NULL, decided_by = NULL, decided_at = NULL,
				decisions = decisions - 1, target_json = undo_json, undo_json = NULL, apply = 'due', tries = 0, next_at = ?3, version = version + 1, updated_at = ?3 WHERE id = ?1 AND version = ?2 AND status = 'decided'`,
		).bind(id, version, now),
		logOf(env, id, 'undone', actorId, now, version + 1),
	]);
	if (!written!.meta.changes) throw new CorrectionError('changed');
	return { version: version + 1, applied: await applyCase(env, id, now) };
}

/** Only if the change beside it was made: the case has the version that the change gave it. */
const logOf = (env: CorrectionsEnv, id: string, action: Decision | 'undone', actorId: string, now: number, version: number, detail?: object) =>
	env.SEARCH_DB!.prepare('INSERT INTO blur_case_log (id, case_id, action, actor_id, at, detail_json) SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE changes() > 0 AND EXISTS (SELECT 1 FROM blur_cases WHERE id = ?2 AND version = ?7)').bind(crypto.randomUUID(), id, action, actorId, now, detail ? JSON.stringify(detail) : null, version);

/** Carries out what is due. Never throws: what fails is tried again by the cron, after 2 minutes, then 4, up to an hour. */
async function applyCase(env: CorrectionsEnv, id: string, now: number): Promise<Case['apply']> {
	const one = await readCase(env, id);
	if (!one || one.apply !== 'due' || !one.targetJson) return one?.apply ?? 'moot';
	const db = env.SEARCH_DB!;
	try {
		const target = JSON.parse(one.targetJson) as Target;
		const there = 'picture' in target ? await setPictureState(env, one, one.ofRev, target.picture, now) : await setVideo(env, one, target.video);
		const end = !there ? 'moot' : 'people' in target && target.people ? 'waits' : 'done';
		const ended = await db.prepare("UPDATE blur_cases SET apply = ?3, tries = 0 WHERE id = ?1 AND version = ?2 AND apply = 'due'").bind(id, one.version, end).run();
		// Decided again meanwhile: that is done by who decided, or by the cron
		return ended.meta.changes ? end : 'due';
	} catch (error) {
		logger.warn('[BlurCorrections] A decision is still to carry out', { id, tries: one.tries + 1, error: message(error) });
		await db.prepare("UPDATE blur_cases SET tries = tries + 1, next_at = ?3 WHERE id = ?1 AND version = ?2 AND apply = 'due'").bind(id, one.version, now + Math.min(60, 2 ** (one.tries + 1)) * MINUTE_MS).run().catch(() => undefined);
		return 'due';
	}
}

/** The record's write moves the files and the index after it (r2-delivery.ts onVideoWritten). False: the video is gone or has another file. */
async function setVideo(env: CorrectionsEnv, one: Case, to: Partial<WomenBlur> | null): Promise<boolean> {
	let same = false;
	await videosOf(env).updateObject(one.subject, (video) => {
		same = video.womenBlur?.of === one.ofRev;
		if (!same || JSON.stringify(video.womenBlur) === JSON.stringify(to)) return false;
		video.womenBlur = to ?? undefined;
		return undefined;
	});
	return same;
}

/** Every minute: decisions that were not carried out to the end. None: one read of an empty index. */
export async function finishCorrections(env: CorrectionsEnv, now = Date.now()): Promise<{ done: number; left: number }> {
	const out = { done: 0, left: 0 };
	if (!env.SEARCH_DB) return out;
	const { results } = await env.SEARCH_DB.prepare(`SELECT id FROM blur_cases WHERE apply = 'due' AND next_at <= ? ORDER BY next_at LIMIT ${AT_ONCE}`).bind(now).all<{ id: string }>();
	for (const { id } of results ?? []) out[(await applyCase(env, id, now)) === 'due' ? 'left' : 'done']++;
	return out;
}

/** An account is erased: what it asked for goes; what it decided stays, without its name. */
export async function eraseCorrectionsOf(db: D1Database, userId: string): Promise<number> {
	const [requests] = await db.batch([
		db.prepare('DELETE FROM blur_requests WHERE user_id = ?').bind(userId),
		db.prepare('UPDATE blur_case_log SET actor_id = ?2 WHERE actor_id = ?1').bind(userId, ERASED_USER_ID),
		db.prepare('UPDATE blur_cases SET decided_by = ?2 WHERE decided_by = ?1').bind(userId, ERASED_USER_ID),
	]);
	return requests!.meta.changes ?? 0;
}

/** What an account asked for, for its copy of its data. */
export async function correctionsAskedBy(db: D1Database, userId: string): Promise<{ kind: Kind; subject: string; want: Want; createdAt: string }[]> {
	const { results } = await db.prepare('SELECT c.kind, c.subject, r.want, r.created_at AS at FROM blur_requests r JOIN blur_cases c ON c.id = r.case_id WHERE r.user_id = ? ORDER BY r.created_at').bind(userId).all<{ kind: Kind; subject: string; want: Want; at: number }>();
	return (results ?? []).map(({ at, ...row }) => ({ ...row, createdAt: new Date(at).toISOString() }));
}
