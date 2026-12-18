/**
 * The Shorts jobs log (search migration 0159 `shorts_job_log`): what happened to a suggestion run or a
 * Short export, a line per step, the newest SHORTS_JOB_LOG_LIMIT per job. The videos admin's Shorts
 * jobs page shows the current round's lines and keeps the rest behind "Earlier attempts".
 *
 * Writing a line never fails or stalls the job: errors are logged at debug and swallowed (an older
 * database without the table, a busy D1).
 */
import { SHORTS_JOB_LOG_LIMIT, type AdminShortsJobKind, type ShortsJobLogEntry, type ShortsJobLogEvent } from '@al-ummah/shared-types';
import { logger } from '../logger';

export interface ShortsJobLogLine {
	kind: AdminShortsJobKind;
	jobId: string;
	round?: number;
	attempt?: number | null;
	event: ShortsJobLogEvent;
	detail?: string | null;
	actorId?: string | null;
	at?: Date;
}

/** Statements that add one line and prune the job's oldest beyond the limit (for a caller's batch). */
export function shortsJobLogStatements(db: D1Database, line: ShortsJobLogLine): D1PreparedStatement[] {
	const at = (line.at ?? new Date()).toISOString();
	return [
		db
			.prepare('INSERT INTO shorts_job_log (job_kind, job_id, round, attempt, at, event, detail, actor_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
			.bind(line.kind, line.jobId, line.round ?? 1, line.attempt ?? null, at, line.event, line.detail?.slice(0, 200) ?? null, line.actorId ?? null),
		db
			.prepare(
				`DELETE FROM shorts_job_log WHERE job_kind = ?1 AND job_id = ?2 AND id <= (SELECT id FROM shorts_job_log WHERE job_kind = ?1 AND job_id = ?2 ORDER BY id DESC LIMIT 1 OFFSET ${SHORTS_JOB_LOG_LIMIT})`,
			)
			.bind(line.kind, line.jobId),
	];
}

/** Adds a line; never throws. */
export async function logShortsJob(db: D1Database | undefined | null, line: ShortsJobLogLine): Promise<void> {
	if (!db) return;
	try {
		await db.batch(shortsJobLogStatements(db, line));
	} catch (error) {
		logger.debug('[ShortsJobLog] Line not written', { kind: line.kind, jobId: line.jobId, event: line.event, error: error instanceof Error ? error.message : String(error) });
	}
}

interface LogRow {
	at: string;
	round: number;
	attempt: number | null;
	event: string;
	detail: string | null;
	actor_id: string | null;
}

const toEntry = (r: LogRow): ShortsJobLogEntry => ({
	at: r.at,
	round: Number(r.round) || 1,
	attempt: r.attempt === null || r.attempt === undefined ? null : Number(r.attempt),
	event: r.event as ShortsJobLogEvent,
	detail: r.detail ?? null,
	actorId: r.actor_id ?? null,
});

/**
 * A job's log, oldest first: the given round only (the current attempt), or every kept line. Also
 * how many kept lines belong to earlier rounds. Empty when the table is missing.
 */
export async function readShortsJobLog(db: D1Database, kind: AdminShortsJobKind, jobId: string, round?: number): Promise<{ lines: ShortsJobLogEntry[]; earlier: number }> {
	try {
		const [lines, earlier] = await Promise.all([
			db
				.prepare(`SELECT at, round, attempt, event, detail, actor_id FROM shorts_job_log WHERE job_kind = ? AND job_id = ? ${round !== undefined ? 'AND round = ?' : ''} ORDER BY id LIMIT ${SHORTS_JOB_LOG_LIMIT}`)
				.bind(...(round !== undefined ? [kind, jobId, round] : [kind, jobId]))
				.all<LogRow>(),
			round !== undefined
				? db.prepare('SELECT COUNT(*) AS n FROM shorts_job_log WHERE job_kind = ? AND job_id = ? AND round < ?').bind(kind, jobId, round).first<{ n: number }>()
				: Promise.resolve({ n: 0 }),
		]);
		return { lines: (lines.results ?? []).map(toEntry), earlier: Number(earlier?.n ?? 0) };
	} catch (error) {
		logger.debug('[ShortsJobLog] Log unreadable', { kind, jobId, error: error instanceof Error ? error.message : String(error) });
		return { lines: [], earlier: 0 };
	}
}

/** The newest line of each job's given round (the list's "what happened last"); one query, index-backed per job. */
export async function latestShortsJobLines(db: D1Database, kind: AdminShortsJobKind, jobs: Array<{ id: string; round: number }>): Promise<Map<string, ShortsJobLogEntry>> {
	const out = new Map<string, ShortsJobLogEntry>();
	if (!jobs.length) return out;
	try {
		const ids = jobs.map((j) => j.id);
		const rows = await db
			.prepare(
				`SELECT l.job_id, l.at, l.round, l.attempt, l.event, l.detail, l.actor_id FROM shorts_job_log l
				 JOIN (SELECT job_id, MAX(id) AS id FROM shorts_job_log WHERE job_kind = ? AND job_id IN (${ids.map(() => '?').join(', ')}) GROUP BY job_id) m ON m.id = l.id`,
			)
			.bind(kind, ...ids)
			.all<LogRow & { job_id: string }>();
		const rounds = new Map(jobs.map((j) => [j.id, j.round]));
		for (const r of rows.results ?? []) {
			// A line from an earlier round is not the current attempt's: the list shows none then
			if (Number(r.round) === rounds.get(r.job_id)) out.set(r.job_id, toEntry(r));
		}
	} catch (error) {
		logger.debug('[ShortsJobLog] Latest lines unreadable', { kind, error: error instanceof Error ? error.message : String(error) });
	}
	return out;
}
