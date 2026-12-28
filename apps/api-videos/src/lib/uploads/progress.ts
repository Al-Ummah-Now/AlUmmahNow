/**
 * How far each upload came, for the admin and for the 14-day rule (table upload_progress,
 * docs/media-delivery/SLOW-UPLOADS.md). Only a view: the stored parts and Bunny decide the offset, so a failed
 * write here never touches the upload.
 */
import { CLIENT_HEADER, parseClientHeader, parseUserAgent } from '@al-ummah/shared-types';
import { logger } from '../logger';
import type { ArrivalEnd } from '../media/store-arriving';

/** A line that moves is noted at most this often; a break always. */
export const NOTE_EVERY_MS = 15_000;
/** Longest an upload waits for its note. */
const NOTE_TIMEOUT_MS = 2_000;
/** A finished upload is shown this long. */
const SHOWN_AFTER_END_MS = 14 * 24 * 3600 * 1000;
/** A row nothing has touched for this long belongs to no upload any more. */
const FORGOTTEN_AFTER_MS = 60 * 24 * 3600 * 1000;

/** Why an upload does not go on: it was interrupted, our storage did not take a piece, or its uploader may not upload any more. */
export type UploadStop = 'interrupted' | 'storage' | 'refused';

/** What the end of a piece says about its upload. */
export const STOP_OF: Record<ArrivalEnd, UploadStop | null> = {
	complete: null,
	cut: 'interrupted',
	store_failed: 'storage',
	overflow: null,
};

/** How fast the pieces of one upload come, kept by its gate between two notes. */
export interface Pace {
	/** When the last request of the upload ended: its next piece is on the line from here. Null in a new gate */
	clock: number | null;
	notedAt: number;
	/** Since the last note: whether bytes came, and the ones whose time is known with that time */
	came: boolean;
	bytes: number;
	ms: number;
}

export const newPace = (): Pace => ({ clock: null, notedAt: 0, came: false, bytes: 0, ms: 0 });

export interface UploadProgressRow {
	video_id: string;
	upload_key: string;
	target: 'r2' | 'bunny';
	file_size: number;
	stored: number;
	timed_bytes: number;
	timed_ms: number;
	started_at: string;
	last_byte_at: string | null;
	speed: number | null;
	breaks: number;
	last_break_at: string | null;
	stopped: UploadStop | null;
	app: string | null;
	app_version: string | null;
	ended_at: string | null;
	updated_at: string;
}

export interface ProgressNote {
	videoId: string;
	uploadKey: string;
	target: 'r2' | 'bunny';
	fileSize: number;
	stored: number;
	/** Bytes came since the last note */
	came: boolean;
	/** Those whose time on the line is known, and that time */
	bytes: number;
	ms: number;
	stopped: UploadStop | null;
	app?: string | null;
	appVersion?: string | null;
}

interface ProgressEnv {
	SEARCH_DB?: D1Database;
}

/** The app with its system ("aun-studio/ios") and the version a request says it comes from; a browser by its name. */
export function uploaderApp(headers: { get(name: string): string | null | undefined }): { app: string | null; appVersion: string | null } {
	const client = parseClientHeader(headers.get(CLIENT_HEADER));
	if (client) return { app: client.os ? `${client.app}/${client.os}` : client.app, appVersion: client.version ?? null };
	const ua = headers.get('User-Agent') ?? '';
	const { browser } = parseUserAgent(ua);
	const known = /^(.{1,40}?)(?: (\d[\d.]{0,20}))?$/.exec(browser ?? '');
	if (known) return { app: known[1]!, appVersion: known[2] ?? null };
	const named = /^([A-Za-z0-9._-]{1,40})\/([A-Za-z0-9._+-]{1,40})/.exec(ua);
	return { app: named?.[1] ?? null, appVersion: named?.[2] ?? null };
}

const SAME = 'upload_key = excluded.upload_key';
const NOTE_SQL = `INSERT INTO upload_progress (video_id, upload_key, target, file_size, stored, started_at, last_byte_at, speed, breaks, last_break_at, stopped, app, app_version, timed_bytes, timed_ms, updated_at)
 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, iif(?9 IS NULL, 0, 1), iif(?9 IS NULL, NULL, ?6), ?9, ?10, ?11, ?12, ?13, ?6)
 ON CONFLICT (video_id) DO UPDATE SET
  started_at = iif(${SAME}, started_at, excluded.started_at),
  last_byte_at = iif(${SAME}, COALESCE(excluded.last_byte_at, last_byte_at), excluded.last_byte_at),
  speed = iif(${SAME}, COALESCE(excluded.speed, speed), excluded.speed),
  breaks = iif(${SAME}, breaks, 0) + excluded.breaks,
  last_break_at = iif(${SAME}, COALESCE(excluded.last_break_at, last_break_at), excluded.last_break_at),
  timed_bytes = iif(${SAME}, timed_bytes, 0) + excluded.timed_bytes,
  timed_ms = iif(${SAME}, timed_ms, 0) + excluded.timed_ms,
  ended_at = NULL,
  upload_key = excluded.upload_key, target = excluded.target, file_size = excluded.file_size, stored = excluded.stored,
  stopped = excluded.stopped, app = COALESCE(excluded.app, app), app_version = COALESCE(excluded.app_version, app_version), updated_at = excluded.updated_at`;

/** Runs one write. Never throws, and never holds the upload up for long. */
async function write(env: ProgressEnv, videoId: string, sql: string, ...values: (string | number | null)[]): Promise<void> {
	if (!env.SEARCH_DB) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			env.SEARCH_DB.prepare(sql).bind(...values).run(),
			new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), NOTE_TIMEOUT_MS); }),
		]);
	} catch (error) {
		logger.warn('[Uploads] Could not note the progress of an upload', { videoId, error: error instanceof Error ? error.message : String(error) });
	} finally {
		clearTimeout(timer);
	}
}

/** Notes where an upload is. */
export async function noteProgress(env: ProgressEnv, note: ProgressNote, now = new Date()): Promise<void> {
	const at = now.toISOString();
	const speed = note.bytes > 0 && note.ms > 0 ? Math.round((note.bytes * 1000) / note.ms) : null;
	await write(env, note.videoId, NOTE_SQL, note.videoId, note.uploadKey, note.target, note.fileSize, note.stored, at, note.came ? at : null, speed, note.stopped, note.app ?? null, note.appVersion ?? null, note.bytes, note.ms);
}

/**
 * Its app asks where to go on: it was interrupted since its last piece (a lost line, a pause, a closed app). Counted
 * once until the next piece, however often the app asks, and not again when we already know why it stopped.
 */
export async function cameBack(env: ProgressEnv, { videoId, uploadKey, stored }: Pick<ProgressNote, 'videoId' | 'uploadKey' | 'stored'>, now = new Date()): Promise<void> {
	await write(env, videoId, `UPDATE upload_progress SET stopped = 'interrupted', breaks = breaks + 1, last_break_at = ?4, stored = ?3, updated_at = ?4
 WHERE video_id = ?1 AND upload_key = ?2 AND stopped IS NULL AND ended_at IS NULL`, videoId, uploadKey, stored, now.toISOString());
}

/** Its uploader may not upload to the channel any more. */
export async function noteRefused(env: ProgressEnv, videoId: string, now = new Date()): Promise<void> {
	await write(env, videoId, `UPDATE upload_progress SET stopped = 'refused', updated_at = ?2 WHERE video_id = ?1 AND stopped IS NOT 'refused' AND ended_at IS NULL`, videoId, now.toISOString());
}

/** With its video or its uploader's account. Throws, so the deletion is tried again. */
export async function deleteUploadProgress(db: D1Database, videoId: string): Promise<void> {
	await db.prepare('DELETE FROM upload_progress WHERE video_id = ?1').bind(videoId).run();
}

/** The upload was cancelled or removed. Never throws: the clean-up takes what stays. */
export async function forgetProgress(env: ProgressEnv, videoId: string): Promise<void> {
	try {
		if (env.SEARCH_DB) await deleteUploadProgress(env.SEARCH_DB, videoId);
	} catch (error) {
		logger.warn('[Uploads] Could not remove the progress of an upload', { videoId, error: error instanceof Error ? error.message : String(error) });
	}
}

/** Every byte is stored: its row stays for SHOWN_AFTER_END_MS. Never throws. */
export async function endProgress(env: ProgressEnv, videoId: string, now = new Date()): Promise<void> {
	try {
		await env.SEARCH_DB?.prepare('UPDATE upload_progress SET stored = file_size, stopped = NULL, ended_at = ?2, updated_at = ?2 WHERE video_id = ?1 AND ended_at IS NULL').bind(videoId, now.toISOString()).run();
	} catch (error) {
		logger.warn('[Uploads] Could not note the end of an upload', { videoId, error: error instanceof Error ? error.message : String(error) });
	}
}

/** Uploads that finished long enough ago, and those that ended without anyone saying so. */
export async function dropForgottenProgress(env: ProgressEnv, now = new Date()): Promise<void> {
	await env.SEARCH_DB?.prepare('DELETE FROM upload_progress WHERE updated_at < ?1 AND (ended_at IS NOT NULL OR updated_at < ?2)').bind(new Date(now.getTime() - SHOWN_AFTER_END_MS).toISOString(), new Date(now.getTime() - FORGOTTEN_AFTER_MS).toISOString()).run();
}

/** Null when nothing is known. Throws when the database fails: a caller that removes uploads must not take that for "no bytes". */
export async function readProgress(env: ProgressEnv, videoId: string): Promise<UploadProgressRow | null> {
	return (await env.SEARCH_DB?.prepare('SELECT * FROM upload_progress WHERE video_id = ?1').bind(videoId).first<UploadProgressRow>()) ?? null;
}

/** The uploads that moved last, first, without those in `hide`. `cursor`: the last page's `nextCursor`. */
export async function progressPage(env: ProgressEnv, { limit, cursor, hide = [] }: { limit: number; cursor?: string; hide?: readonly string[] }): Promise<{ rows: UploadProgressRow[]; nextCursor: string | null }> {
	const [before, id] = cursor?.split('~') ?? [];
	const { results = [] } = (await env.SEARCH_DB?.prepare(
		`SELECT * FROM upload_progress WHERE (?1 IS NULL OR (updated_at, video_id) < (?1, ?2)) AND video_id NOT IN (SELECT value FROM json_each(?3))
		 ORDER BY updated_at DESC, video_id DESC LIMIT ?4`,
	).bind(before ?? null, id ?? null, JSON.stringify(hide), limit + 1).all<UploadProgressRow>()) ?? {};
	const rows = results.slice(0, limit);
	const last = results.length > limit ? rows[rows.length - 1] : undefined;
	return { rows, nextCursor: last ? `${last.updated_at}~${last.video_id}` : null };
}
