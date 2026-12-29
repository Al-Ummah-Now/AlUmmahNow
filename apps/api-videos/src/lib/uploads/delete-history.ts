/**
 * The delete history of the upload reaper (`ops/upload-reaper/audit/`, reaper.ts) keeps a copy of the video's record and of
 * Bunny's from before the delete. No code reads the copy: it is there to bring a video back by hand, so it is kept as long
 * as the account it belongs to. What was deleted when, and by whom, stays.
 *
 *   delete          → an empty object `by-owner/<user id>/<row>` for everyone the copy names, before the row is written
 *   account erasure → finds the rows through it: the owner's copies go whole, a member who uploaded for someone else is
 *                     taken out of theirs
 *   under a case    → a copy a takedown needs stays as it is, is noted under `look-again/`, and goes when no case needs it
 *   every hour      → looks at `look-again/`, and, until it has seen everything once, at the rows and results stored before
 *                     this existed (accounts erased earlier included), WALK at a time
 */
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { isUnderTakedown } from '../privacy/erase-targets';
import { DELETED_USER_ID } from '../privacy/user-data';
import type { OperationBudget } from '../privacy/scan';
import { isOwnershipComplete } from '../search/ownership';
import { REAPER_AUDIT_PREFIX, REAPER_ITEM_PREFIX, itemKey, type AuditRow, type ReaperItem } from './reaper';
import { deleteStaleItemRows } from './stale-list';

export const COPY_OWNERS_PREFIX = 'ops/upload-reaper/by-owner/';
export const LOOK_AGAIN_PREFIX = 'ops/upload-reaper/look-again/';
export const HISTORY_WALK_KEY = 'ops/upload-reaper/history-walk.json';
/** Stored rows and results one run looks at */
const WALK = 500;
/** Reads and writes for one copy at most: the row, the record, the channel, the case, the write, its notes */
const COPY_OPERATIONS = 9;

export interface HistoryEnv {
	global_settings: R2Bucket;
	videos: R2Bucket;
	channels: R2Bucket;
	profiles: R2Bucket;
	SEARCH_DB?: D1Database;
	/** The Auth service's accounts, read only */
	AUTH_DB?: Pick<D1Database, 'prepare'>;
}

type Copy = { userId?: unknown; uploadedBy?: unknown; createdBy?: unknown; channelId?: unknown; csamTakedown?: unknown };
type HistoryRow = Omit<AuditRow, 'backup'> & { backup: { bunny: unknown; record: Copy | null }; copyErasedAt?: string };

const PEOPLE = ['userId', 'uploadedBy', 'createdBy'] as const;
const peopleOf = (copy: Copy | null | undefined): string[] => [...new Set(PEOPLE.map((field) => copy?.[field]).filter((id): id is string => typeof id === 'string' && !!id && id !== DELETED_USER_ID))];
const nameOf = (key: string) => key.slice(REAPER_AUDIT_PREFIX.length);
const noteKey = (prefix: string, userId: string, key: string) => `${prefix}${encodeURIComponent(userId)}/${nameOf(key)}`;

/** Before a row with a copy is written: whoever it names finds it. */
export async function noteCopyOwners(env: Pick<HistoryEnv, 'global_settings'>, key: string, record: unknown): Promise<void> {
	await Promise.all(peopleOf(record as Copy | null).map((id) => env.global_settings.put(noteKey(COPY_OWNERS_PREFIX, id, key), '')));
}

/** After it was written: an account erased meanwhile has looked for its copies already. */
export async function noteErasedOwners(env: Pick<HistoryEnv, 'global_settings' | 'profiles'>, key: string, record: unknown): Promise<void> {
	for (const id of peopleOf(record as Copy | null)) if (!(await env.profiles.head(id))) await lookAgain(env, id, key, false);
}

/** `erased`: its erasure ran. Without it the account is looked up first. */
async function lookAgain(env: Pick<HistoryEnv, 'global_settings'>, userId: string, key: string, erased: boolean): Promise<void> {
	await env.global_settings.put(noteKey(LOOK_AGAIN_PREFIX, userId, key), JSON.stringify({ erased }));
}

async function readJson<T>(bucket: R2Bucket, key: string): Promise<T | null> {
	const object = await bucket.get(key);
	return object ? await object.json<T>() : null;
}

/** A case is about the video, its channel or its account, or its record is kept for one. */
async function neededForCase(env: HistoryEnv, videoId: string, copy: Copy): Promise<boolean> {
	if (copy.csamTakedown || (await readJson<Copy>(env.videos, videoId))?.csamTakedown) return true;
	if (!env.SEARCH_DB) return true;
	return isUnderTakedown(env.SEARCH_DB, [
		{ kind: 'video', id: videoId },
		...(typeof copy.channelId === 'string' ? [{ kind: 'channel' as const, id: copy.channelId }] : []),
		...peopleOf(copy).map((id) => ({ kind: 'user' as const, id })),
	]);
}

/** Takes an erased account out of one copy. False: a case needs it, and it is noted for later. */
async function eraseFromCopy(env: HistoryEnv, key: string, userId: string, now = new Date()): Promise<boolean> {
	const rows = new R2Repository<HistoryRow>(env.global_settings);
	const row = await rows.getObject(key);
	const copy = row?.backup?.record;
	if (!row || !copy || !peopleOf(copy).includes(userId)) return true;
	if (await neededForCase(env, row.videoId, copy)) {
		await lookAgain(env, userId, key, true);
		return false;
	}
	// A channel that went to another account took its videos along
	const channel = copy.userId === userId && typeof copy.channelId === 'string' && copy.channelId !== userId ? await readJson<Copy>(env.channels, copy.channelId) : null;
	const owner = typeof channel?.userId === 'string' && channel.userId !== userId && channel.userId !== DELETED_USER_ID ? channel.userId : null;
	if (owner) await env.global_settings.put(noteKey(COPY_OWNERS_PREFIX, owner, key), '');
	await rows.updateObject(key, (fresh) => {
		const record = fresh.backup?.record;
		if (!record || !peopleOf(record).includes(userId)) return false;
		if (record.userId === userId && !owner) {
			fresh.backup = { bunny: null, record: null };
			fresh.copyErasedAt = now.toISOString();
			return true;
		}
		if (record.userId === userId) record.userId = owner;
		for (const field of PEOPLE) if (record[field] === userId) record[field] = DELETED_USER_ID;
		return true;
	});
	return true;
}

/** Account erasure, after the profile is gone. Runs again from where it stopped when the budget ends. */
export async function eraseFromDeleteHistory(env: HistoryEnv, userId: string, budget: Pick<OperationBudget, 'spend'>): Promise<number> {
	const prefix = noteKey(COPY_OWNERS_PREFIX, userId, REAPER_AUDIT_PREFIX);
	let erased = 0;
	for (;;) {
		budget.spend();
		// What is done is deleted, so the first page is always the next one
		const page = await env.global_settings.list({ prefix, limit: 100 });
		for (const { key: note } of page.objects) {
			budget.spend(COPY_OPERATIONS);
			if (await eraseFromCopy(env, `${REAPER_AUDIT_PREFIX}${note.slice(prefix.length)}`, userId)) erased++;
			await env.global_settings.delete(note);
		}
		if (!page.objects.length) return erased;
	}
}

/**
 * Whether an account was erased: Auth does not have it, its profile is gone and so is everything it had. A video kept for
 * a case does not count, an erasure leaves it. The caller has made sure that the ownership index is whole.
 */
async function wasErased(env: HistoryEnv, userId: string): Promise<boolean> {
	if (await env.profiles.head(userId)) return false;
	if ((await env.AUTH_DB!.prepare('SELECT 1 AS n FROM users WHERE id = ? AND deleted_at IS NULL').bind(userId).all()).results.length) return false;
	const { results } = await env
		.SEARCH_DB!.prepare(`SELECT kind, id FROM content_ownership WHERE kind IN ('channel', 'playlist', 'stream', 'video') AND owner_id = ? LIMIT 20`)
		.bind(userId)
		.all<{ kind: string; id: string }>();
	for (const { kind, id } of results) if (kind !== 'video' || !(await readJson<Copy>(env.videos, id))?.csamTakedown) return false;
	return true;
}

interface Walk {
	/** The last key looked at, of each kind */
	history?: string;
	results?: string;
	doneAt?: string;
}

export interface HistoryTidy {
	/** Copies and results of erased accounts taken out */
	erased: number;
	/** Copies a case still needs */
	held: number;
	/** Rows and results stored earlier that were looked at */
	seen: number;
	complete: boolean;
}

/** The hourly run. Throws when a store fails; the next one goes on where it stopped. */
export async function tidyDeleteHistory(env: HistoryEnv, limit = WALK): Promise<HistoryTidy> {
	const out: HistoryTidy = { erased: 0, held: 0, seen: 0, complete: false };
	if (!env.AUTH_DB) throw new Error('AUTH_DB is not bound: whether an account was erased cannot be told');
	// Without the whole index an account could look as if it had nothing left
	if (!env.SEARCH_DB || !(await isOwnershipComplete(env.SEARCH_DB as never, 'video')) || !(await isOwnershipComplete(env.SEARCH_DB as never, 'channel'))) return out;
	const known = new Map<string, Promise<boolean>>();
	const gone = (id: string) => known.get(id) ?? known.set(id, wasErased(env, id)).get(id)!;
	const settings = env.global_settings;

	let cursor: string | undefined;
	do {
		const page = await settings.list({ prefix: LOOK_AGAIN_PREFIX, cursor, limit: 1000 });
		cursor = page.truncated ? page.cursor : undefined;
		for (const { key: note } of page.objects) {
			const [person, name] = note.slice(LOOK_AGAIN_PREFIX.length).split('/') as [string, string];
			const userId = decodeURIComponent(person);
			if ((await readJson<{ erased?: boolean }>(settings, note))?.erased || (await gone(userId))) {
				if (!(await eraseFromCopy(env, `${REAPER_AUDIT_PREFIX}${name}`, userId))) {
					out.held++;
					continue;
				}
				out.erased++;
			}
			await settings.delete(note);
		}
	} while (cursor);

	const walk = (await readJson<Walk>(settings, HISTORY_WALK_KEY)) ?? {};
	if (walk.doneAt) return { ...out, complete: true };
	const each = async (prefix: string, field: 'history' | 'results', look: (key: string) => Promise<void>): Promise<boolean> => {
		while (out.seen < limit) {
			const page = await settings.list({ prefix, startAfter: walk[field], limit: Math.min(100, limit - out.seen) });
			for (const { key } of page.objects) await look(key);
			out.seen += page.objects.length;
			if (page.objects.length) {
				walk[field] = page.objects[page.objects.length - 1]!.key;
				await settings.put(HISTORY_WALK_KEY, JSON.stringify(walk));
			}
			if (!page.truncated) return true;
		}
		return false;
	};
	const historyDone = await each(REAPER_AUDIT_PREFIX, 'history', async (key) => {
		const copy = (await readJson<HistoryRow>(settings, key).catch(() => unreadable(key)))?.backup?.record;
		// The note first: an erasure that runs now either finds it or is seen here
		await noteCopyOwners(env, key, copy);
		for (const id of peopleOf(copy)) {
			if (!(await gone(id))) continue;
			if (await eraseFromCopy(env, key, id)) out.erased++;
			else out.held++;
			await settings.delete(noteKey(COPY_OWNERS_PREFIX, id, key));
		}
	});
	const resultsDone = historyDone && (await each(REAPER_ITEM_PREFIX, 'results', async (key) => {
		const item = await readJson<ReaperItem>(settings, key).catch(() => unreadable(key));
		const owner = item?.record?.userId;
		// A result goes with its video (lib/videoSideRecords.ts); these were left behind before it did
		if (!owner || owner === DELETED_USER_ID || (await env.videos.head(item.videoId)) || !(await gone(owner))) return;
		await settings.delete(itemKey(item.videoId));
		await deleteStaleItemRows(env.SEARCH_DB!, item.videoId);
		out.erased++;
	}));
	out.complete = resultsDone;
	if (resultsDone) await settings.put(HISTORY_WALK_KEY, JSON.stringify({ ...walk, doneAt: new Date().toISOString() }));
	return out;
}

function unreadable(key: string): null {
	logger.warn('[UploadReaper] A stored row cannot be read', { key });
	return null;
}
