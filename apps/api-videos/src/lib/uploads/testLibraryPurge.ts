/**
 * Test-library purge (QA / stage only; 2026-11-10 incident).
 *
 * Until the owner delete queued a Bunny delete (lib/uploads/bunnyDelete.ts),
 * every deleted upload stayed in the Bunny library. QA and stage share one
 * library, which reached ~25,800 videos for ~290 records; its encoding queue
 * was full of our own deleted test uploads. The upload reaper never removes
 * those (it keeps ready or encoding orphans and needs the upload marker), so
 * this job removes every Bunny video of this environment that has no record.
 *
 * A queued, resumable loop on the processing-check queue (kind
 * `test-library-purge`, sharing that queue's retries and DLQ):
 *
 *   admin Start (dry run or live) → state running, message { runId, page 1 }
 *   message → list one page of the library → per video: keep or delete →
 *   next message (same page when something was deleted: the rest moved up)
 *   → finished when a page is empty or the last page deleted nothing.
 *
 * Kept: another environment's video (name prefix rule), younger than
 * MIN_AGE_MS (an upload in flight writes its record seconds after creating
 * the Bunny video), a video with a live record, a video a live stream refers to.
 *
 * Soft-deleted records (2026-11-11 incident): since creator deletes became
 * restorable for 30 days (lib/videoTrash.ts) the record stays and nothing
 * deletes its Bunny video until the 30-day cleanup. Every E2E cleanup is such
 * a delete, so the library grew from ~300 to ~3,900 videos in 18 hours and
 * the throwaway encodes held the encoding queue again (stage uploads stayed
 * "processing"). In a test library the Bunny video of a record deleted more
 * than SOFT_DELETED_MIN_AGE_MS ago is deleted too: a restore after that
 * brings back the record without its video, which only QA / stage accept.
 *
 * The record store must vouch (2026-12-06 incident): after the Cloudflare account
 * move the OLD account's stage worker kept its hourly cron. Its record store
 * held only the Nov 29-30 copy, so at 05:47Z it found "no record" for the 8
 * videos the new stage seed had made an hour earlier and deleted them from the
 * shared library (the new stage's records still pointed at them; the release's
 * stage thumbnail check failed). A worker cannot tell "never ours" from "ours,
 * written somewhere it cannot see", so a video without a record is deleted only
 * when this worker's own store proves it was live after the video was made:
 * the newest Bunny ref in media_provider_refs whose record still exists
 * (storeVouchedAt) must be newer than the video. An empty or freshly emptied
 * store, a stale copy in another deployment, or an unreadable one vouches for
 * nothing, and the run deletes no recordless video (kept 'store-unverified' or
 * 'newer-than-store'; state.storeUnverified, warn log). Leaks wait until the
 * env writes its next record, which in a test library is minutes.
 *
 * Every deletion logs at warn ([TestLibraryPurge] Deleted, with the GUIDs) and
 * writes a row to test_library_purge_log (search D1), so Media diagnostics and
 * the admin purge panel show who deleted what and why.
 *
 * Scheduled: the hourly cron starts a live run (startScheduledPurge) when none
 * is running, so a leak can never pile up for more than an hour or so.
 * Idempotent: deleting a video already gone (404) is fine; a stopped or
 * superseded run's message is dropped; every message re-reads the state.
 * A failing page retries with backoff; after the last delivery the run is
 * flagged failed (admin Start resumes from its page) and the queue
 * dead-letters the message.
 *
 * Never runs in production: the worker must have BUNNY_TEST_LIBRARY="true"
 * (wrangler.qa.jsonc and the stage env only) and ENVIRONMENT must not be
 * "production".
 */

import { z } from 'zod';
import { RecordId } from '../../validation/identifiers';
import { readRecordByBunnyGuid } from '../media/refs';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { belongsToEnv, deleteBunnyVideo, listBunnyVideos, type BunnyView, type ReaperEnv } from './reaper';

export const PURGE_KIND = 'test-library-purge';
export const PURGE_STATE_KEY = 'ops/test-library-purge/state.json';
/** Videos per library page (each needs an R2 head and maybe a Bunny delete). */
export const PURGE_PAGE_SIZE = 50;
/** A Bunny video younger than this may be an upload whose record is about to land. */
export const PURGE_MIN_AGE_MS = 60 * 60 * 1000;
export const PURGE_MAX_DELIVERIES = 6;
/** Videos of one page checked and deleted at once (Bunny API calls in flight). */
export const PURGE_CONCURRENCY = 10;
/** Admin Start limits: a wipe may go down to 10 min (an upload in flight writes its record within seconds) and up to 50 in flight. */
export const PURGE_MIN_AGE_FLOOR_MS = 10 * 60 * 1000;
export const PURGE_MAX_CONCURRENCY = 50;
export const PURGE_MAX_PAGE_SIZE = 100;
/** Bunny answered 429: wait and retry this video (1 s, 2 s, 4 s, 8 s), then fail the page. */
export const PURGE_429_RETRIES = 4;
const RECENT_LIMIT = 50;
/** At the end of the library another lap starts from page 1 while the last lap deleted at least this many… */
export const PURGE_LAP_MIN_DELETES = 50;
/** …up to this many laps. */
export const PURGE_MAX_LAPS = 5;
/** A soft-deleted record's Bunny video goes once the delete is this old (tests restore within minutes). */
export const SOFT_DELETED_MIN_AGE_MS = 30 * 60 * 1000;
/** Actor of the runs the hourly cron starts. */
export const SCHEDULED_PURGE_ACTOR = 'cron:hourly';
/**
 * Newest Bunny refs tried when looking for one whose record still exists (storeVouchedAt). Refs
 * rows outlive a permanent delete, so after an E2E run the newest few may all be gone; the scan
 * stops at the first ref with a record (normally the first).
 */
export const PURGE_VOUCH_REFS = 50;
/** Audit rows returned to the admin panel, and how long they are kept. */
export const PURGE_AUDIT_LIMIT = 50;
export const PURGE_AUDIT_RETENTION_DAYS = 90;

export type PurgeStatus = 'running' | 'stopped' | 'finished' | 'failed';

export interface PurgeState {
	runId: string;
	status: PurgeStatus;
	dryRun: boolean;
	page: number;
	startedAt: string;
	startedBy: string;
	updatedAt: string;
	finishedAt?: string;
	stoppedBy?: string;
	/** Library size at the last page listed */
	bunnyTotal?: number;
	scanned: number;
	deleted: number;
	/** Dry run: what a live run would delete */
	wouldDelete: number;
	kept: Record<string, number>;
	recent: { videoId: string; title?: string; status?: number; at: string; reason?: string }[];
	/** The last page found no record store able to vouch for recordless videos (none deleted) */
	storeUnverified?: boolean;
	/** When the store was last proven live (newest ref with a record), as seen by the last page */
	storeVouchedAt?: string | null;
	lastError?: string;
	attempts?: number;
	/** Start options (absent on runs started before them: the defaults) */
	minAgeMs?: number;
	concurrency?: number;
	pageSize?: number;
	/** Bunny 429 answers seen; a page that saw one halves the next page's concurrency */
	throttled?: number;
	/** Only these Bunny statuses are deleted (a "stuck first" pass); absent: every status */
	statuses?: number[];
	/** Deleted (or, in a dry run, would delete) per Bunny status */
	deletedByStatus?: Record<string, number>;
	/** Other environments' videos (never deleted) seen per Bunny status, counted on each listing */
	otherEnvByStatus?: Record<string, number>;
	/** Lap through the library (1 = first) and deletions in the current lap */
	lap?: number;
	lapDeleted?: number;
	/** Videos Bunny refused to delete (5xx / 4xx other than 404 and 429): skipped so they never block a page */
	deleteFailed?: { videoId: string; status?: number; error: string; at: string }[];
}

export interface PurgeMessage {
	kind: typeof PURGE_KIND;
	runId: string;
	page: number;
}

export type PurgeEnv = ReaperEnv & { BUNNY_TEST_LIBRARY?: string; ENVIRONMENT?: string };

const PurgeBody = z.object({
	kind: z.literal(PURGE_KIND),
	runId: RecordId, page: z.number().int().positive(),
});

export function isPurgeMessage(body: unknown): body is PurgeMessage {
	return PurgeBody.safeParse(body).success;
}

/** Only a QA / stage worker that declares its library a test library. */
export function purgeAllowed(env: Pick<PurgeEnv, 'BUNNY_TEST_LIBRARY' | 'ENVIRONMENT'>): boolean {
	return env.BUNNY_TEST_LIBRARY === 'true' && (env.ENVIRONMENT ?? '').toLowerCase() !== 'production';
}

export type PurgeDecision =
	| { action: 'delete'; reason: string }
	| {
			action: 'keep';
			reason: 'other-env' | 'young' | 'has-record' | 'recently-deleted' | 'live-stream' | 'no-id' | 'status-later' | 'store-unverified' | 'newer-than-store';
	  };

/** What the purge needs from a video record: whether it is soft-deleted, and since when. */
export type RecordView = { isDeleted?: unknown; deletedAt?: unknown; ownerDeletion?: { at?: unknown } } | null;

/** When the record was soft-deleted (ms), or null for a live record. */
export function softDeletedAt(record: RecordView): number | null {
	if (!record || record.isDeleted !== true) return null;
	const at = typeof record.deletedAt === 'string' ? record.deletedAt : typeof record.ownerDeletion?.at === 'string' ? record.ownerDeletion.at : '';
	const ms = Date.parse(at);
	// Deleted but undated: treat as just deleted (kept until the record says more)
	return Number.isFinite(ms) ? ms : Number.NaN;
}

/**
 * Bunny statuses that hold the library's encoding slots: 0 Created, 1 Uploaded,
 * 2 Processing, 3 Transcoding, 7 JIT segmenting. QA, 2026-11-10: leaked test
 * videos in these states kept every new upload at "processing 0%".
 */
export const STUCK_STATUSES = [0, 1, 2, 3, 7] as const;

/** Pure: what to do with one Bunny video. */
export function decidePurge(input: {
	video: BunnyView;
	prefix: string;
	now: number;
	hasRecord: boolean;
	/** The record's soft delete time (ms) when it is soft-deleted (softDeletedAt) */
	deletedAt?: number | null;
	liveStreamRef: boolean;
	/**
	 * When this env's record store was last proven live (storeVouchedAt, ms), or null when it
	 * cannot vouch at all. A video without a record is deleted only when it is older than this.
	 */
	vouchedAt: number | null;
	minAgeMs?: number;
	statuses?: readonly number[];
}): PurgeDecision {
	const { video } = input;
	if (!video.guid) return { action: 'keep', reason: 'no-id' };
	if (!belongsToEnv(video.title, input.prefix)) return { action: 'keep', reason: 'other-env' };
	const created = Date.parse(video.dateUploaded || '');
	// Unknown age counts as young: never delete what may be in flight
	if (!Number.isFinite(created) || input.now - created < (input.minAgeMs ?? PURGE_MIN_AGE_MS)) return { action: 'keep', reason: 'young' };
	let reason = 'No record';
	if (input.hasRecord) {
		const deletedAt = input.deletedAt;
		if (deletedAt === null || deletedAt === undefined) return { action: 'keep', reason: 'has-record' };
		if (!Number.isFinite(deletedAt) || input.now - deletedAt < SOFT_DELETED_MIN_AGE_MS) return { action: 'keep', reason: 'recently-deleted' };
		reason = 'Record soft-deleted';
	} else {
		// "No record" is only trusted from a store that was demonstrably live after the video was made
		if (input.vouchedAt === null || !Number.isFinite(input.vouchedAt)) return { action: 'keep', reason: 'store-unverified' };
		if (created >= input.vouchedAt) return { action: 'keep', reason: 'newer-than-store' };
	}
	if (input.liveStreamRef) return { action: 'keep', reason: 'live-stream' };
	if (input.statuses && !input.statuses.includes(video.status ?? -1)) return { action: 'keep', reason: 'status-later' };
	return { action: 'delete', reason: `${reason}; Bunny status ${video.status}` };
}

/** Next page after one page: the same one when deletes moved the rest up. */
/**
 * Next page after one page. The same page again only when at least half of it
 * was deleted (the rest moved up into it); otherwise on to the next page.
 * Re-listing on every deletion kept QA run 4f7346af (2026-11-10) on page 3 for
 * good: new test uploads keep arriving at the top of the newest-first list
 * and each listing found a few more. What a move-on skips is caught by the
 * next lap (runPurgePage).
 */
export function nextPurgePage(input: { page: number; listed: number; deleted: number; total: number; dryRun: boolean; pageSize?: number }): number | null {
	if (input.listed === 0) return null;
	if (!input.dryRun && input.deleted > 0 && input.deleted * 2 >= input.listed) return input.page;
	if (input.page * (input.pageSize ?? PURGE_PAGE_SIZE) >= input.total) return null;
	return input.page + 1;
}

const JSON_META = { httpMetadata: { contentType: 'application/json' } };

function repo(env: PurgeEnv): R2Repository<PurgeState> {
	return new R2Repository<PurgeState>(env.global_settings);
}

export async function readPurgeState(env: Pick<PurgeEnv, 'global_settings'>): Promise<PurgeState | null> {
	try {
		return (await (await env.global_settings.get(PURGE_STATE_KEY))?.json<PurgeState>()) ?? null;
	} catch {
		return null;
	}
}

/** Admin Start: a new run, or resume a stopped / failed one at its page. */
/** Start options an admin may set, clamped to the safe ranges. */
export function purgeOptions(input: { minAgeMinutes?: unknown; concurrency?: unknown; pageSize?: unknown; statuses?: unknown }): { minAgeMs: number; concurrency: number; pageSize: number; statuses?: number[] } {
	const int = (v: unknown, fallback: number, min: number, max: number) => {
		const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback;
		return Math.min(max, Math.max(min, n));
	};
	const statuses = Array.isArray(input.statuses)
		? [...new Set(input.statuses.filter((v): v is number => Number.isInteger(v) && v >= 0 && v <= 10))].sort((a, b) => a - b)
		: [];
	return {
		...(statuses.length ? { statuses } : {}),
		minAgeMs: int(input.minAgeMinutes, PURGE_MIN_AGE_MS / 60000, PURGE_MIN_AGE_FLOOR_MS / 60000, 24 * 60) * 60000,
		concurrency: int(input.concurrency, PURGE_CONCURRENCY, 1, PURGE_MAX_CONCURRENCY),
		pageSize: int(input.pageSize, PURGE_PAGE_SIZE, 10, PURGE_MAX_PAGE_SIZE),
	};
}

export async function startPurge(
	env: PurgeEnv,
	opts: { actor: string; dryRun: boolean; resume?: boolean; now?: Date; minAgeMinutes?: unknown; concurrency?: unknown; pageSize?: unknown; statuses?: unknown },
): Promise<PurgeState> {
	if (!purgeAllowed(env)) throw new Error('The test-library purge runs only on a QA / stage worker (BUNNY_TEST_LIBRARY)');
	if (!env.PROCESSING_CHECK_QUEUE) throw new Error('PROCESSING_CHECK_QUEUE is not bound');
	const now = (opts.now ?? new Date()).toISOString();
	const previous = await readPurgeState(env);
	if (previous?.status === 'running') throw new Error('A purge is already running; stop it first');
	const resume = !!opts.resume && !!previous && previous.dryRun === opts.dryRun && previous.status !== 'finished';
	const state: PurgeState = resume
		? { ...previous!, runId: crypto.randomUUID(), status: 'running', updatedAt: now, lastError: undefined, attempts: undefined, finishedAt: undefined }
		: {
				runId: crypto.randomUUID(),
				status: 'running',
				dryRun: opts.dryRun,
				page: 1,
				startedAt: now,
				startedBy: opts.actor,
				updatedAt: now,
				scanned: 0,
				deleted: 0,
				wouldDelete: 0,
				kept: {},
				recent: [],
				...purgeOptions(opts),
			};
	await env.global_settings.put(PURGE_STATE_KEY, JSON.stringify(state), JSON_META);
	await env.PROCESSING_CHECK_QUEUE.send({ kind: PURGE_KIND, runId: state.runId, page: state.page } satisfies PurgeMessage);
	logger.info('[TestLibraryPurge] Started', { runId: state.runId, dryRun: state.dryRun, page: state.page, actor: opts.actor, resume });
	return state;
}

/** Admin Stop: the run's next message is dropped. */
export async function stopPurge(env: PurgeEnv, actor: string, now = new Date()): Promise<PurgeState | null> {
	let out: PurgeState | null = null;
	await repo(env).updateObject(PURGE_STATE_KEY, (fresh) => {
		if (fresh.status !== 'running') return false;
		fresh.status = 'stopped';
		fresh.stoppedBy = actor;
		fresh.updatedAt = now.toISOString();
		return true;
	});
	out = await readPurgeState(env);
	logger.info('[TestLibraryPurge] Stopped', { actor, runId: out?.runId });
	return out;
}

/**
 * When this env's record store was last proven live: the creation time (ms) of the newest
 * Bunny ref in media_provider_refs whose record still exists in the videos bucket, or null
 * (no D1, no refs, or none of the newest PURGE_VOUCH_REFS has a record: an emptied or stale
 * store). Throws when D1 or R2 fails, so the page retries instead of guessing.
 */
export async function storeVouchedAt(env: Pick<PurgeEnv, 'videos' | 'SEARCH_DB'>): Promise<number | null> {
	if (!env.SEARCH_DB) return null;
	const { results } = await env.SEARCH_DB.prepare(
		"SELECT video_id, created_at FROM media_provider_refs WHERE provider = 'bunny' ORDER BY created_at DESC LIMIT ?1",
	)
		.bind(PURGE_VOUCH_REFS)
		.all<{ video_id: string; created_at: string }>();
	for (const row of results ?? []) {
		const at = Date.parse(row.created_at);
		if (!Number.isFinite(at)) continue;
		if (await env.videos.head(row.video_id)) return at;
	}
	return null;
}

export interface PurgeAuditRow {
	runId: string;
	at: string;
	videoId: string;
	title: string | null;
	status: number | null;
	reason: string;
	actor: string;
}

/** Audit rows of the deletions (search D1 test_library_purge_log), newest first. Best effort: [] without D1. */
export async function listPurgeAudit(env: Pick<PurgeEnv, 'SEARCH_DB'>, limit = PURGE_AUDIT_LIMIT): Promise<PurgeAuditRow[]> {
	if (!env.SEARCH_DB) return [];
	try {
		const { results } = await env.SEARCH_DB.prepare(
			'SELECT run_id, at, bunny_guid, title, bunny_status, reason, actor FROM test_library_purge_log ORDER BY id DESC LIMIT ?1',
		)
			.bind(limit)
			.all<{ run_id: string; at: string; bunny_guid: string; title: string | null; bunny_status: number | null; reason: string; actor: string }>();
		return (results ?? []).map((r) => ({ runId: r.run_id, at: r.at, videoId: r.bunny_guid, title: r.title, status: r.bunny_status, reason: r.reason, actor: r.actor }));
	} catch (error) {
		logger.warn('[TestLibraryPurge] Could not read the audit log', { error: error instanceof Error ? error.message : String(error) });
		return [];
	}
}

async function writePurgeAudit(env: PurgeEnv, rows: PurgeAuditRow[], now: Date): Promise<void> {
	if (!rows.length) return;
	if (!env.SEARCH_DB) {
		logger.error('[TestLibraryPurge] Deletions not audited: SEARCH_DB is not bound', { count: rows.length });
		return;
	}
	const insert = env.SEARCH_DB.prepare(
		'INSERT INTO test_library_purge_log (run_id, at, bunny_guid, title, bunny_status, reason, actor) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
	);
	const cutoff = new Date(now.getTime() - PURGE_AUDIT_RETENTION_DAYS * 86400 * 1000).toISOString();
	try {
		await env.SEARCH_DB.batch([
			...rows.map((r) => insert.bind(r.runId, r.at, r.videoId, r.title, r.status, r.reason, r.actor)),
			env.SEARCH_DB.prepare('DELETE FROM test_library_purge_log WHERE at < ?1').bind(cutoff),
		]);
	} catch (error) {
		// The warn line above still names every GUID; a missing audit row must be visible
		logger.error('[TestLibraryPurge] Could not write the audit rows', { count: rows.length, error: error instanceof Error ? error.message : String(error) });
	}
}

/** Text of every live stream record, read once per page. */
async function liveStreamTexts(env: Pick<PurgeEnv, 'videos'>): Promise<string[]> {
	const texts: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await env.videos.list({ prefix: 'livestream:', cursor, limit: 500 });
		for (const object of page.objects) {
			const text = await (await env.videos.get(object.key))?.text();
			if (text) texts.push(text);
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return texts;
}

/**
 * The record of a Bunny video: undefined when there is none; null when it
 * exists but cannot be parsed (counts as live: never delete what we cannot read).
 */
/** The record of a Bunny GUID: by id (legacy videos), else through media_provider_refs (lib/media/refs.ts). */
async function readRecord(env: Pick<PurgeEnv, 'videos' | 'SEARCH_DB'>, id: string): Promise<RecordView | undefined> {
	let found: { record: unknown } | null;
	try {
		found = await readRecordByBunnyGuid<unknown>(env as never, id);
	} catch (error) {
		// An unreadable record is a record: never delete a video whose record could not be read
		if (error instanceof SyntaxError) return {};
		throw error;
	}
	if (!found) return undefined;
	const parsed = found.record as RecordView;
	return parsed && typeof parsed === 'object' ? parsed : {};
}

/**
 * Hourly cron (QA / stage only): a live run with the default options unless
 * one is running. A run that stopped answering (no update for 3 hours) is
 * superseded. Never throws.
 */
export async function startScheduledPurge(env: PurgeEnv, now = new Date()): Promise<PurgeState | null> {
	if (!purgeAllowed(env) || !env.PROCESSING_CHECK_QUEUE) return null;
	try {
		const previous = await readPurgeState(env);
		if (previous?.status === 'running') {
			const idle = now.getTime() - (Date.parse(previous.updatedAt) || 0);
			if (idle < 3 * 3600 * 1000) return null;
			await repo(env).updateObject(PURGE_STATE_KEY, (fresh) => {
				if (fresh.runId !== previous.runId || fresh.status !== 'running') return false;
				fresh.status = 'stopped';
				fresh.stoppedBy = SCHEDULED_PURGE_ACTOR;
				fresh.updatedAt = now.toISOString();
				return true;
			});
		}
		return await startPurge(env, { actor: SCHEDULED_PURGE_ACTOR, dryRun: false, now });
	} catch (error) {
		logger.error('[TestLibraryPurge] Scheduled start failed', { error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

/** One page of a run. Throws on transient trouble (the queue retries). */
export async function runPurgePage(env: PurgeEnv, message: PurgeMessage, now = new Date()): Promise<{ next: number | null; deleted: number } | null> {
	const state = await readPurgeState(env);
	if (!state || state.runId !== message.runId || state.status !== 'running') return null;
	if (!purgeAllowed(env)) {
		await repo(env).updateObject(PURGE_STATE_KEY, (fresh) => {
			if (fresh.runId !== message.runId) return false;
			fresh.status = 'failed';
			fresh.lastError = 'Not a test library (BUNNY_TEST_LIBRARY)';
			fresh.updatedAt = now.toISOString();
			return true;
		});
		return null;
	}
	const prefix = env.BUNNY_NAME_PREFIX ?? '';
	const pageSize = state.pageSize ?? PURGE_PAGE_SIZE;
	const minAgeMs = state.minAgeMs ?? PURGE_MIN_AGE_MS;
	const concurrency = state.concurrency ?? PURGE_CONCURRENCY;
	let throttled = 0;
	const byStatus: Record<string, number> = {};
	const otherEnv: Record<string, number> = {};
	const failedNow: NonNullable<PurgeState['deleteFailed']> = [];
	const listed = await listBunnyVideos(env, message.page, pageSize);
	const lives = listed.items.length ? await liveStreamTexts(env) : [];
	// Read once per page: a store that cannot vouch keeps every recordless video
	const vouchedAt = listed.items.length ? await storeVouchedAt(env) : null;
	const kept: Record<string, number> = {};
	const removed: PurgeState['recent'] = [];
	let candidates = 0;
	// Videos of a page are independent: up to PURGE_CONCURRENCY at once. One at a
	// time, each Bunny DELETE (~2 s) made a page of 50 take ~1 min (QA, 2026-11-10:
	// ~17 h for the 25k leaked videos). A failure rejects the page; the queue
	// retries it, and videos already deleted answer 404 (done).
	const one = async (video: BunnyView): Promise<void> => {
		const id = video.guid ?? '';
		const record = id ? await readRecord(env, id) : undefined;
		const decision = decidePurge({
			video,
			prefix,
			now: now.getTime(),
			hasRecord: record !== undefined,
			deletedAt: record === undefined ? null : softDeletedAt(record),
			liveStreamRef: !!id && lives.some((t) => t.includes(id)),
			vouchedAt,
			minAgeMs,
			statuses: state.statuses,
		});
		if (decision.action === 'keep') {
			kept[decision.reason] = (kept[decision.reason] ?? 0) + 1;
			if (decision.reason === 'other-env') otherEnv[String(video.status)] = (otherEnv[String(video.status)] ?? 0) + 1;
			return;
		}
		if (state.dryRun) {
			candidates++;
			byStatus[String(video.status)] = (byStatus[String(video.status)] ?? 0) + 1;
			return;
		}
		// Re-check right before the delete: a record may have landed (or been restored) since the read
		const fresh = await readRecord(env, id);
		if (fresh !== undefined && softDeletedAt(fresh) === null) {
			kept['has-record'] = (kept['has-record'] ?? 0) + 1;
			return;
		}
		candidates++;
		for (let attempt = 0; ; attempt++) {
			try {
				await deleteBunnyVideo(env, id);
				break;
			} catch (error) {
				const text = error instanceof Error ? error.message : String(error);
				// Bunny refuses this one video (e.g. HTTP 500 on a stuck upload, QA 2026-11-10): record it
				// and move on, so one undeletable video never stalls the whole run
				if (/HTTP (5\d\d|4(?!04|29)\d\d)/.test(text)) {
					failedNow.push({ videoId: id, status: video.status, error: text.slice(0, 200), at: now.toISOString() });
					kept['delete-failed'] = (kept['delete-failed'] ?? 0) + 1;
					return;
				}
				// Bunny's API rate limit: back off and retry this video; anything else (network) fails the page
				if (!/HTTP 429/.test(text) || attempt >= PURGE_429_RETRIES) throw error;
				throttled++;
				await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
			}
		}
		byStatus[String(video.status)] = (byStatus[String(video.status)] ?? 0) + 1;
		removed.push({ videoId: id, title: video.title, status: video.status, at: now.toISOString(), reason: decision.reason });
	};
	let cursor = 0;
	await Promise.all(
		Array.from({ length: Math.min(concurrency, listed.items.length) }, async () => {
			while (cursor < listed.items.length) await one(listed.items[cursor++]);
		}),
	);
	const deleted = state.dryRun ? 0 : removed.length;
	const unverified = (kept['store-unverified'] ?? 0) > 0;
	if (removed.length) {
		logger.warn('[TestLibraryPurge] Deleted', {
			runId: message.runId,
			page: message.page,
			actor: state.startedBy,
			prefix,
			storeVouchedAt: vouchedAt === null ? null : new Date(vouchedAt).toISOString(),
			deleted: removed.map((r) => ({ id: r.videoId, status: r.status, reason: r.reason })),
		});
		await writePurgeAudit(
			env,
			removed.map((r) => ({ runId: message.runId, at: r.at, videoId: r.videoId, title: r.title ?? null, status: r.status ?? null, reason: r.reason ?? '', actor: state.startedBy })),
			now,
		);
	}
	if (unverified) {
		logger.warn('[TestLibraryPurge] Record store cannot vouch: recordless videos kept', {
			runId: message.runId,
			page: message.page,
			kept: kept['store-unverified'],
			hint: 'No Bunny ref in media_provider_refs has a record (empty, freshly emptied or stale store); nothing recordless is deleted until this env writes a record',
		});
	}
	let next = nextPurgePage({ page: message.page, listed: listed.items.length, deleted, total: listed.totalItems, dryRun: state.dryRun, pageSize });
	// End of the library: another lap catches what moving on skipped, while laps still find enough
	let lap = state.lap ?? 1;
	let lapDeleted = (state.lapDeleted ?? 0) + deleted;
	if (next === null && !state.dryRun && lapDeleted >= PURGE_LAP_MIN_DELETES && lap < PURGE_MAX_LAPS) {
		next = 1;
		lap += 1;
		lapDeleted = 0;
	}

	let current = true;
	await repo(env).updateObject(PURGE_STATE_KEY, (fresh) => {
		if (fresh.runId !== message.runId) {
			current = false;
			return false;
		}
		fresh.scanned += listed.items.length;
		fresh.deleted += deleted;
		if (state.dryRun) fresh.wouldDelete += candidates;
		for (const [reason, n] of Object.entries(kept)) fresh.kept[reason] = (fresh.kept[reason] ?? 0) + n;
		fresh.recent = [...removed, ...fresh.recent].slice(0, RECENT_LIMIT);
		fresh.bunnyTotal = listed.totalItems;
		fresh.storeUnverified = unverified || undefined;
		fresh.storeVouchedAt = vouchedAt === null ? null : new Date(vouchedAt).toISOString();
		fresh.page = next ?? message.page;
		fresh.lap = lap;
		fresh.lapDeleted = lapDeleted;
		fresh.updatedAt = now.toISOString();
		fresh.attempts = undefined;
		fresh.lastError = undefined;
		if (failedNow.length) {
			const known = new Set((fresh.deleteFailed ?? []).map((f) => f.videoId));
			fresh.deleteFailed = [...(fresh.deleteFailed ?? []), ...failedNow.filter((f) => !known.has(f.videoId))].slice(-200);
		}
		for (const [k, n] of Object.entries(byStatus)) (fresh.deletedByStatus ??= {})[k] = (fresh.deletedByStatus[k] ?? 0) + n;
		for (const [k, n] of Object.entries(otherEnv)) (fresh.otherEnvByStatus ??= {})[k] = (fresh.otherEnvByStatus[k] ?? 0) + n;
		if (throttled) {
			fresh.throttled = (fresh.throttled ?? 0) + throttled;
			// Bunny pushed back: half as many in flight from the next page on
			fresh.concurrency = Math.max(2, Math.floor((fresh.concurrency ?? PURGE_CONCURRENCY) / 2));
		}
		if (next === null && fresh.status === 'running') {
			fresh.status = 'finished';
			fresh.finishedAt = fresh.updatedAt;
		}
		return true;
	});
	logger.info('[TestLibraryPurge] Page done', {
		runId: message.runId,
		page: message.page,
		listed: listed.items.length,
		total: listed.totalItems,
		deleted,
		candidates,
		kept,
		next,
		deletedIds: removed.map((r) => r.videoId),
	});
	// Stopped meanwhile: the next message drops itself
	if (current && next !== null) await env.PROCESSING_CHECK_QUEUE!.send({ kind: PURGE_KIND, runId: message.runId, page: next } satisfies PurgeMessage);
	return { next, deleted };
}

interface QueueMessageLike<T> {
	body: T;
	attempts: number;
	ack(): void;
	retry(options?: { delaySeconds?: number }): void;
}

export function purgeRetryDelaySeconds(attempts: number): number {
	return Math.min(3600, 60 * 4 ** Math.max(0, attempts - 1));
}

export async function handlePurgeBatch(batch: { messages: readonly QueueMessageLike<unknown>[] }, env: PurgeEnv): Promise<void> {
	for (const msg of batch.messages) {
		const body = msg.body as PurgeMessage;
		if (!isPurgeMessage(body)) {
			logger.error('[TestLibraryPurge] Malformed message dropped');
			msg.ack();
			continue;
		}
		try {
			await runPurgePage(env, body);
			msg.ack();
		} catch (error) {
			const text = error instanceof Error ? error.message : String(error);
			const last = msg.attempts >= PURGE_MAX_DELIVERIES;
			logger[last ? 'error' : 'warn']('[TestLibraryPurge] Page failed', { runId: body.runId, page: body.page, attempts: msg.attempts, last, error: text });
			try {
				await repo(env).updateObject(PURGE_STATE_KEY, (fresh) => {
					if (fresh.runId !== body.runId) return false;
					fresh.attempts = msg.attempts;
					fresh.lastError = text.slice(0, 500);
					fresh.updatedAt = new Date().toISOString();
					// Flagged for an admin (Start resumes at this page); the queue dead-letters the message
					if (last && fresh.status === 'running') fresh.status = 'failed';
					return true;
				});
			} catch {
				// The retry below still happens
			}
			msg.retry({ delaySeconds: purgeRetryDelaySeconds(msg.attempts) });
		}
	}
}
