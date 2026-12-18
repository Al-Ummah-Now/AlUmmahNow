/**
 * The videos admin's Shorts jobs page (admin-api /api/content/shorts/*): Short suggestion runs and
 * Short exports over a range of UTC days, the range's numbers, the jobs with their state, reason and
 * current attempt's log, a job's detail and its full log.
 *
 * Every query is bounded: by created_at (idx_*_created, idx_*_status_created, idx_*_channel_created,
 * search migration 0159) and a page of at most ADMIN_SHORTS_JOBS_PAGE_MAX, or by one month
 * (idx_*_month_owner) and ADMIN_SHORTS_ALLOWANCE_ROWS owners. Nothing reads a whole table.
 */
import {
	CF_METERS,
	ADMIN_SHORTS_ACTIVE_EXTRACT_STATUSES,
	ADMIN_SHORTS_ACTIVE_RUN_STATUSES,
	ADMIN_SHORTS_ALLOWANCE_ROWS,
	ADMIN_SHORTS_JOBS_PAGE_MAX,
	SHORT_EXTRACTION_STATUSES,
	SHORT_SUGGESTION_RUN_STATUSES,
	featureGate,
	medianOf,
	shortsJobRangeBounds,
	shortsMonthKey,
	type AdminShortExtraction,
	type AdminShortSuggestionRun,
	type AdminShortsJobDetail,
	type AdminShortsJobKind,
	type AdminShortsJobState,
	type AdminShortsJobsPage,
	type AdminShortsJobsSummary,
	type AdminShortsReasonCount,
	type ShortsJobLogEntry,
	type SwitchesEnv,
} from '@al-ummah/shared-types';
import { channelOwnerTier } from '../creatorTiers';
import { logger } from '../logger';
import { reconcileShortExtraction, type ShortExtractAdminEnv, type ShortExtractionRow } from '../studio/shorts';
import { latestShortsJobLines, readShortsJobLog } from './jobLog';
import { ShortSuggestionHttpError, allowanceMinutes, readRun, type RunRow } from './suggestions';

/** Workers AI list price per neuron, from the one price list the Costs page bills with (shared-types cost-billing) */
export const USD_PER_NEURON = CF_METERS.workers_ai_neurons.price / CF_METERS.workers_ai_neurons.unit;

export type ShortsAdminEnv = ShortExtractAdminEnv & SwitchesEnv & { SEARCH_DB?: D1Database };

type Range = { from: string; to: string; days: number };

const db = (env: ShortsAdminEnv): D1Database => {
	if (!env.SEARCH_DB) throw new ShortSuggestionHttpError(503, 'unavailable');
	return env.SEARCH_DB;
};
const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(', ');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
const ratio = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 10_000) / 10_000 : null);

// --- States --------------------------------------------------------------------------------------

/** The statuses a tab lists (every tab names its statuses, so the query reads the status index). */
export function statusesFor(kind: AdminShortsJobKind, state: AdminShortsJobState): readonly string[] {
	const all = kind === 'suggest' ? SHORT_SUGGESTION_RUN_STATUSES : SHORT_EXTRACTION_STATUSES;
	const active = kind === 'suggest' ? ADMIN_SHORTS_ACTIVE_RUN_STATUSES : ADMIN_SHORTS_ACTIVE_EXTRACT_STATUSES;
	switch (state) {
		case 'active':
			return active;
		case 'all':
			return all;
		case 'cancelled':
			// A run has no cancelled status: it is failed with reason `cancelled`
			return kind === 'suggest' ? [] : ['cancelled'];
		default:
			return [state];
	}
}

// --- Cursor --------------------------------------------------------------------------------------

export function encodeCursor(row: { created_at: string; id: string }): string {
	return btoa(JSON.stringify([row.created_at, row.id])).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function decodeCursor(cursor: string | undefined | null): { createdAt: string; id: string } | null {
	if (!cursor) return null;
	try {
		const [createdAt, id] = JSON.parse(atob(cursor.replace(/-/g, '+').replace(/_/g, '/'))) as unknown[];
		return typeof createdAt === 'string' && typeof id === 'string' && createdAt.length <= 40 && id.length <= 128 ? { createdAt, id } : null;
	} catch {
		return null;
	}
}

// --- Rows → views --------------------------------------------------------------------------------

async function videoTitles(env: ShortsAdminEnv, ids: string[]): Promise<Map<string, string>> {
	const unique = [...new Set(ids)];
	if (!unique.length) return new Map();
	try {
		const rows = await db(env)
			.prepare(`SELECT id, json_extract(payload, '$.title') AS title FROM search_videos WHERE id IN (${placeholders(unique.length)})`)
			.bind(...unique)
			.all<{ id: string; title: string | null }>();
		return new Map((rows.results ?? []).filter((r) => typeof r.title === 'string' && r.title).map((r) => [r.id, r.title!]));
	} catch (error) {
		// Titles are a nicety: the page still lists the jobs by video id
		logger.debug('[ShortsJobs] Video titles unavailable', { error: error instanceof Error ? error.message : String(error) });
		return new Map();
	}
}

async function suggestionCounts(env: ShortsAdminEnv, runIds: string[]): Promise<Map<string, { kept: number; used: number; total: number }>> {
	if (!runIds.length) return new Map();
	const rows = await db(env)
		.prepare(
			`SELECT run_id, COUNT(*) AS total, SUM(CASE WHEN status <> 'dismissed' THEN 1 ELSE 0 END) AS kept, SUM(CASE WHEN status = 'extracted' THEN 1 ELSE 0 END) AS used
			 FROM short_suggestions WHERE run_id IN (${placeholders(runIds.length)}) GROUP BY run_id`,
		)
		.bind(...runIds)
		.all<{ run_id: string; total: number; kept: number; used: number }>();
	return new Map((rows.results ?? []).map((r) => [r.run_id, { total: num(r.total), kept: num(r.kept), used: num(r.used) }]));
}

export function toAdminRun(r: RunRow, extra: { title?: string | null; counts?: { kept: number; used: number; total: number }; lastLog?: ShortsJobLogEntry | null }): AdminShortSuggestionRun {
	const neurons = num(r.neurons_used);
	return {
		kind: 'suggest',
		id: r.id,
		videoId: r.video_id,
		videoTitle: extra.title ?? null,
		channelId: r.channel_id,
		ownerId: r.owner_id,
		requestedBy: r.requested_by,
		trigger: r.trigger,
		status: r.status,
		error: r.error,
		model: r.model,
		promptVersion: r.prompt_version ?? null,
		round: num(r.round) || 1,
		attempt: num(r.attempt),
		transcriptSource: r.transcript_source,
		transcriptLanguage: r.transcript_language,
		captionJobId: r.caption_job_id,
		durationSec: num(r.duration_sec),
		countedMinutes: num(r.counted_minutes),
		// Runs written before the count existed: the rows still there are the best answer
		suggestionsMade: r.suggestions_made ?? (r.status === 'ready' && extra.counts ? extra.counts.total : null),
		suggestionsKept: extra.counts?.kept ?? 0,
		suggestionsUsed: extra.counts?.used ?? 0,
		neuronsUsed: Math.round(neurons * 1000) / 1000,
		costUsd: Math.round(neurons * USD_PER_NEURON * 1e6) / 1e6,
		createdAt: r.created_at,
		updatedAt: r.updated_at,
		completedAt: r.completed_at,
		lastLog: extra.lastLog ?? null,
	};
}

export function toAdminExtract(r: ShortExtractionRow, extra: { title?: string | null; lastLog?: ShortsJobLogEntry | null }): AdminShortExtraction {
	return {
		kind: 'extract',
		id: r.id,
		sourceVideoId: r.source_video_id,
		sourceTitle: extra.title ?? null,
		targetVideoId: r.target_video_id,
		channelId: r.channel_id,
		ownerId: r.owner_id,
		createdBy: r.created_by,
		status: r.status,
		error: r.error,
		progress: Math.max(0, Math.min(100, Math.round(num(r.progress)))),
		attempts: Math.max(1, num(r.attempts)),
		startSec: num(r.start_ms) / 1000,
		endSec: num(r.end_ms) / 1000,
		suggestionId: r.suggestion_id,
		countedMonth: r.counted_month,
		createdAt: r.created_at,
		updatedAt: r.updated_at,
		finishedAt: r.finished_at,
		lastLog: extra.lastLog ?? null,
	};
}

// --- The list ------------------------------------------------------------------------------------

export interface ShortsJobsQuery {
	kind: AdminShortsJobKind;
	state: AdminShortsJobState;
	range: Range;
	channelId?: string;
	limit?: number;
	cursor?: string | null;
}

function whereOf(kind: AdminShortsJobKind, q: Pick<ShortsJobsQuery, 'range' | 'channelId'>, statuses: readonly string[] | null): { sql: string; params: unknown[] } {
	const { start, end } = shortsJobRangeBounds(q.range);
	const where = ['created_at >= ?', 'created_at < ?'];
	const params: unknown[] = [start, end];
	if (statuses) {
		where.unshift(`status IN (${placeholders(statuses.length)})`);
		params.unshift(...statuses);
	}
	if (q.channelId) {
		where.push('channel_id = ?');
		params.push(q.channelId);
	}
	return { sql: where.join(' AND '), params };
}

export async function listShortsJobs(env: ShortsAdminEnv, q: ShortsJobsQuery): Promise<AdminShortsJobsPage> {
	const table = q.kind === 'suggest' ? 'short_suggestion_runs' : 'short_extractions';
	const limit = Math.min(ADMIN_SHORTS_JOBS_PAGE_MAX, Math.max(1, Math.floor(q.limit ?? 50)));
	const statuses = statusesFor(q.kind, q.state);
	const after = decodeCursor(q.cursor);
	if (q.cursor && !after) throw new ShortSuggestionHttpError(400, 'invalid_cursor');
	// A run "cancelled" is a failed run with that reason
	const runCancelled = q.kind === 'suggest' && q.state === 'cancelled';
	const filter = whereOf(q.kind, q, runCancelled ? ['failed'] : statuses);
	const extra = runCancelled ? " AND error = 'cancelled'" : '';
	const keyset = after ? ' AND (created_at < ? OR (created_at = ? AND id < ?))' : '';
	const counted = whereOf(q.kind, q, null);
	const [page, counts] = await Promise.all([
		db(env)
			.prepare(`SELECT * FROM ${table} WHERE ${filter.sql}${extra}${keyset} ORDER BY created_at DESC, id DESC LIMIT ?`)
			.bind(...filter.params, ...(after ? [after.createdAt, after.createdAt, after.id] : []), limit + 1)
			.all<RunRow & ShortExtractionRow>(),
		db(env)
			.prepare(`SELECT status, ${q.kind === 'suggest' ? "SUM(CASE WHEN error = 'cancelled' THEN 1 ELSE 0 END)" : '0'} AS cancelled_runs, COUNT(*) AS n FROM ${table} WHERE ${counted.sql} GROUP BY status`)
			.bind(...counted.params)
			.all<{ status: string; n: number; cancelled_runs: number }>(),
	]);
	const rows = page.results ?? [];
	const more = rows.length > limit;
	const shown = more ? rows.slice(0, limit) : rows;
	const tabCounts: Partial<Record<AdminShortsJobState, number>> = { active: 0, failed: 0, ready: 0, cancelled: 0, all: 0 };
	const active: readonly string[] = q.kind === 'suggest' ? ADMIN_SHORTS_ACTIVE_RUN_STATUSES : ADMIN_SHORTS_ACTIVE_EXTRACT_STATUSES;
	for (const c of counts.results ?? []) {
		const n = num(c.n);
		tabCounts.all! += n;
		if (active.includes(c.status)) tabCounts.active! += n;
		else if (c.status === 'failed' || c.status === 'ready' || c.status === 'cancelled') tabCounts[c.status]! += n;
		if (q.kind === 'suggest') tabCounts.cancelled! += num(c.cancelled_runs);
	}
	if (q.kind === 'suggest') {
		const runs = shown as RunRow[];
		const [titles, sCounts, lines] = await Promise.all([
			videoTitles(env, runs.map((r) => r.video_id)),
			suggestionCounts(env, runs.map((r) => r.id)),
			latestShortsJobLines(db(env), 'suggest', runs.map((r) => ({ id: r.id, round: num(r.round) || 1 }))),
		]);
		return {
			kind: 'suggest',
			jobs: runs.map((r) => toAdminRun(r, { title: titles.get(r.video_id), counts: sCounts.get(r.id), lastLog: lines.get(r.id) })),
			nextCursor: more ? encodeCursor(shown[shown.length - 1]!) : null,
			counts: tabCounts,
		};
	}
	const exports = shown as ShortExtractionRow[];
	const [titles, lines] = await Promise.all([
		videoTitles(env, exports.map((r) => r.source_video_id)),
		latestShortsJobLines(db(env), 'extract', exports.map((r) => ({ id: r.id, round: Math.max(1, num(r.attempts)) }))),
	]);
	return {
		kind: 'extract',
		jobs: exports.map((r) => toAdminExtract(r, { title: titles.get(r.source_video_id), lastLog: lines.get(r.id) })),
		nextCursor: more ? encodeCursor(shown[shown.length - 1]!) : null,
		counts: tabCounts,
	};
}

// --- Detail --------------------------------------------------------------------------------------

export async function shortsJobDetail(env: ShortsAdminEnv, kind: AdminShortsJobKind, id: string, now = new Date()): Promise<AdminShortsJobDetail> {
	if (kind === 'suggest') {
		const run = await readRun(env, id);
		if (!run) throw new ShortSuggestionHttpError(404, 'run_not_found');
		const round = num(run.round) || 1;
		const [titles, counts, log, suggestions] = await Promise.all([
			videoTitles(env, [run.video_id]),
			suggestionCounts(env, [run.id]),
			readShortsJobLog(db(env), 'suggest', id, round),
			db(env)
				.prepare('SELECT id, start_sec, end_sec, title_en, title_ar, score, status, extracted_video_id FROM short_suggestions WHERE run_id = ? ORDER BY score DESC, id LIMIT 8')
				.bind(id)
				.all<{ id: string; start_sec: number; end_sec: number; title_en: string; title_ar: string; score: number; status: string; extracted_video_id: string | null }>(),
		]);
		const lastLog = log.lines[log.lines.length - 1] ?? null;
		return {
			job: toAdminRun(run, { title: titles.get(run.video_id), counts: counts.get(run.id), lastLog }),
			log: log.lines,
			earlierLogLines: log.earlier,
			suggestions: (suggestions.results ?? []).map((s) => ({
				id: s.id, startSec: num(s.start_sec), endSec: num(s.end_sec), titleEn: s.title_en, titleAr: s.title_ar, score: num(s.score), status: s.status, extractedVideoId: s.extracted_video_id,
			})),
		};
	}
	// Reading an export settles a render the media worker gave up on, as Studio would on its next look
	const { row, render } = await reconcileShortExtraction(env, id, now);
	const round = Math.max(1, num(row.attempts));
	const [titles, log] = await Promise.all([videoTitles(env, [row.source_video_id]), readShortsJobLog(db(env), 'extract', id, round)]);
	return {
		job: toAdminExtract(row, { title: titles.get(row.source_video_id), lastLog: log.lines[log.lines.length - 1] ?? null }),
		log: log.lines,
		earlierLogLines: log.earlier,
		render,
	};
}

/** Every kept log line of a job (the "Earlier attempts" dialog), oldest first. */
export async function shortsJobFullLog(env: ShortsAdminEnv, kind: AdminShortsJobKind, id: string): Promise<{ lines: ShortsJobLogEntry[] }> {
	const { lines } = await readShortsJobLog(db(env), kind, id);
	return { lines };
}

// --- Numbers -------------------------------------------------------------------------------------

async function reasons(env: ShortsAdminEnv, table: string, start: string, end: string): Promise<AdminShortsReasonCount[]> {
	const rows = await db(env)
		.prepare(`SELECT COALESCE(error, 'failed') AS reason, COUNT(*) AS n FROM ${table} WHERE status = 'failed' AND created_at >= ? AND created_at < ? GROUP BY reason ORDER BY n DESC, reason LIMIT 20`)
		.bind(start, end)
		.all<{ reason: string; n: number }>();
	return (rows.results ?? []).map((r) => ({ reason: r.reason, count: num(r.n) }));
}

/** Average and median seconds from created_at to the finish column of the table's ready jobs in range. */
async function timings(env: ShortsAdminEnv, table: string, finish: string, start: string, end: string): Promise<{ avg: number | null; median: number | null }> {
	const span = `(julianday(${finish}) - julianday(created_at)) * 86400.0`;
	const where = `status = 'ready' AND ${finish} IS NOT NULL AND created_at >= ? AND created_at < ?`;
	const agg = await db(env).prepare(`SELECT COUNT(*) AS n, AVG(${span}) AS avg FROM ${table} WHERE ${where}`).bind(start, end).first<{ n: number; avg: number | null }>();
	const n = num(agg?.n);
	if (!n) return { avg: null, median: null };
	// The middle one or two rows only (OFFSET), never the whole range in memory
	const mid = await db(env)
		.prepare(`SELECT ${span} AS s FROM ${table} WHERE ${where} ORDER BY s LIMIT ? OFFSET ?`)
		.bind(start, end, n % 2 ? 1 : 2, Math.floor((n - 1) / 2))
		.all<{ s: number }>();
	const values = (mid.results ?? []).map((r) => num(r.s)).sort((a, b) => a - b);
	const round = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
	return { avg: round(num(agg?.avg)), median: round(medianOf(values)) };
}

async function allowances(env: ShortsAdminEnv, now: Date): Promise<AdminShortsJobsSummary['allowances']> {
	const month = shortsMonthKey(now);
	const [runs, exports] = await Promise.all([
		db(env)
			.prepare(
				`SELECT owner_id, SUM(CASE WHEN trigger = 'manual' THEN counted_minutes ELSE 0 END) AS manual, SUM(CASE WHEN trigger = 'auto' THEN counted_minutes ELSE 0 END) AS auto
				 FROM short_suggestion_runs WHERE counted_month = ? GROUP BY owner_id HAVING SUM(counted_minutes) > 0 ORDER BY SUM(counted_minutes) DESC, owner_id LIMIT ?`,
			)
			.bind(month, ADMIN_SHORTS_ALLOWANCE_ROWS)
			.all<{ owner_id: string; manual: number; auto: number }>(),
		db(env)
			.prepare(`SELECT owner_id, COUNT(*) AS n FROM short_extractions WHERE counted_month = ? GROUP BY owner_id ORDER BY n DESC, owner_id LIMIT ?`)
			.bind(month, ADMIN_SHORTS_ALLOWANCE_ROWS)
			.all<{ owner_id: string; n: number }>(),
	]);
	const owners = [...new Set([...(runs.results ?? []).map((r) => r.owner_id), ...(exports.results ?? []).map((r) => r.owner_id)])];
	const tiers = new Map(await Promise.all(owners.map(async (o) => [o, await channelOwnerTier(db(env), o).catch(() => null)] as const)));
	return {
		month,
		suggest: (runs.results ?? []).map((r) => {
			const tier = tiers.get(r.owner_id) ?? null;
			return {
				ownerId: r.owner_id,
				tierId: tier?.id ?? null,
				unlimited: !!tier?.unlimited,
				manualMinutes: num(r.manual),
				autoMinutes: num(r.auto),
				manualLimitMinutes: allowanceMinutes(tier, 'manual') ?? 0,
				autoLimitMinutes: allowanceMinutes(tier, 'auto') ?? 0,
			};
		}),
		extract: (exports.results ?? []).map((r) => {
			const tier = tiers.get(r.owner_id) ?? null;
			return { ownerId: r.owner_id, tierId: tier?.id ?? null, unlimited: !!tier?.unlimited, made: num(r.n), limit: tier?.shortsExtractPerMonth ?? 0 };
		}),
	};
}

async function switchOn(env: ShortsAdminEnv, key: 'shortsSuggest' | 'shortsSuggestAuto' | 'shortsExtract'): Promise<boolean> {
	try {
		return (await featureGate(env, key)).on;
	} catch {
		return false;
	}
}

export async function shortsJobsSummary(env: ShortsAdminEnv, range: Range, now = new Date()): Promise<AdminShortsJobsSummary> {
	const { start, end } = shortsJobRangeBounds(range);
	const [runStates, runReasons, runTimes, ready, used, exportStates, exportReasons, exportTimes, owners, suggestOn, autoOn, extractOn] = await Promise.all([
		db(env)
			.prepare('SELECT status, trigger, COUNT(*) AS n, SUM(neurons_used) AS neurons FROM short_suggestion_runs WHERE created_at >= ? AND created_at < ? GROUP BY status, trigger')
			.bind(start, end)
			.all<{ status: string; trigger: string; n: number; neurons: number }>(),
		reasons(env, 'short_suggestion_runs', start, end),
		timings(env, 'short_suggestion_runs', 'completed_at', start, end),
		db(env)
			.prepare(
				`SELECT SUM(duration_sec) AS seconds, SUM(COALESCE(suggestions_made, 0)) AS made, SUM(CASE WHEN suggestions_made IS NOT NULL THEN 1 ELSE 0 END) AS counted
				 FROM short_suggestion_runs WHERE status = 'ready' AND created_at >= ? AND created_at < ?`,
			)
			.bind(start, end)
			.first<{ seconds: number; made: number; counted: number }>(),
		db(env)
			.prepare(
				`SELECT COUNT(*) AS n FROM short_suggestions WHERE status = 'extracted' AND run_id IN
				   (SELECT id FROM short_suggestion_runs WHERE status = 'ready' AND created_at >= ? AND created_at < ?)`,
			)
			.bind(start, end)
			.first<{ n: number }>(),
		db(env)
			.prepare('SELECT status, COUNT(*) AS n, SUM(CASE WHEN suggestion_id IS NOT NULL THEN 1 ELSE 0 END) AS from_suggestions FROM short_extractions WHERE created_at >= ? AND created_at < ? GROUP BY status')
			.bind(start, end)
			.all<{ status: string; n: number; from_suggestions: number }>(),
		reasons(env, 'short_extractions', start, end),
		timings(env, 'short_extractions', 'finished_at', start, end),
		allowances(env, now),
		switchOn(env, 'shortsSuggest'),
		switchOn(env, 'shortsSuggestAuto'),
		switchOn(env, 'shortsExtract'),
	]);

	const s = { runs: 0, ready: 0, failed: 0, active: 0, manual: 0, auto: 0, neurons: 0 };
	for (const r of runStates.results ?? []) {
		const n = num(r.n);
		s.runs += n;
		s.neurons += num(r.neurons);
		if (r.trigger === 'auto') s.auto += n;
		else s.manual += n;
		if (r.status === 'ready') s.ready += n;
		else if (r.status === 'failed') s.failed += n;
		else s.active += n;
	}
	const made = num(ready?.made);
	const usedCount = num(used?.n);
	const e = { total: 0, made: 0, failed: 0, active: 0, cancelled: 0, fromSuggestions: 0 };
	for (const r of exportStates.results ?? []) {
		const n = num(r.n);
		e.total += n;
		e.fromSuggestions += num(r.from_suggestions);
		if (r.status === 'ready') e.made += n;
		else if (r.status === 'failed') e.failed += n;
		else if (r.status === 'cancelled') e.cancelled += n;
		else e.active += n;
	}
	return {
		range,
		suggest: {
			...s,
			neurons: Math.round(s.neurons),
			estimatedUsd: Math.round(s.neurons * USD_PER_NEURON * 1e6) / 1e6,
			successRate: ratio(s.ready, s.ready + s.failed),
			failuresByReason: runReasons,
			avgSeconds: runTimes.avg,
			medianSeconds: runTimes.median,
			minutesAnalysed: Math.round(num(ready?.seconds) / 60),
			suggestionsMade: made,
			suggestionsPerRun: num(ready?.counted) > 0 ? Math.round((made / num(ready?.counted)) * 10) / 10 : null,
			suggestionsUsed: usedCount,
			usedShare: ratio(usedCount, made),
		},
		extract: {
			...e,
			successRate: ratio(e.made, e.made + e.failed),
			failuresByReason: exportReasons,
			avgSeconds: exportTimes.avg,
			medianSeconds: exportTimes.median,
		},
		allowances: owners,
		switches: { shortsSuggest: suggestOn, shortsSuggestAuto: autoOn, shortsExtract: extractOn },
	};
}
