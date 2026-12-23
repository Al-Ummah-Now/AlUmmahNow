/**
 * The desktop widgets of Admin Tools (admin-api lib/widgets-sections.ts): the three answers only this service can read, the
 * live viewers (VIEW_COUNTER) and the view and visit counters (NOTIFICATIONS_DB). Counts and public titles only: a stream or
 * video that is not public, hidden, deleted or not published yet is counted, and never named.
 */
import { countLiveViewers } from './live/viewers';
import { READY_SQL } from './search/ownership';

const DAY_MS = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const num = (v: unknown) => Number(v) || 0;

/** Rows of content_ownership (alias `o`) anyone may see. */
const PUBLIC = `o.is_public = 1 AND o.is_hidden = 0 AND o.is_deleted = 0`;

export interface LiveWidget {
	now: { title: string | null; startedAt: number; viewers: number | null; peak: number }[];
	/** Streams on air, the ones past the list too */
	live: number;
	next: { title: string; at: number }[];
	last: { title: string | null; startedAt: number; endedAt: number; peak: number }[];
}

/** Streams a widget lists at most; each one on air is one viewer count. */
const LIVE_LIST = 10;
/** The newest sessions looked through for the ones that ended (a stream can have several, and tests are left out). */
const RECENT_SESSIONS = 40;

export async function liveWidget(env: { SEARCH_DB: D1Database; VIEW_COUNTER?: unknown }, now = Date.now()): Promise<LiveWidget> {
	const db = env.SEARCH_DB;
	const title = `(SELECT o.title FROM content_ownership o WHERE o.kind = 'stream' AND o.id = s.stream_id AND ${PUBLIC}) AS title`;
	type Session = { stream_id: string; title: string | null; started: number; ended_at: number | null; peak: number };
	const [onAir, recent, scheduled] = await Promise.all([
		db.prepare(`SELECT s.stream_id, ${title}, COALESCE(s.first_segment_at, s.ingest_connected_at, s.created_at) AS started, s.ended_at, s.peak_viewers AS peak
			FROM live_sessions s WHERE s.status = 'live' AND s.is_test = 0 LIMIT 200`).all<Session>(),
		db.prepare(`SELECT s.stream_id, ${title}, s.first_segment_at AS started, s.ended_at, s.peak_viewers AS peak
			FROM (SELECT * FROM live_sessions ORDER BY created_at DESC LIMIT ${RECENT_SESSIONS}) s
			WHERE s.status = 'ended' AND s.is_test = 0 AND s.first_segment_at IS NOT NULL AND s.ended_at IS NOT NULL ORDER BY s.ended_at DESC`).all<Session>(),
		db.prepare(`SELECT o.title, m.scheduled_start_at AS at FROM live_stream_metadata m JOIN content_ownership o ON o.kind = 'stream' AND o.id = m.stream_id AND ${PUBLIC}
			WHERE m.status = 'scheduled' AND m.scheduled_start_at > ? ORDER BY m.scheduled_start_at LIMIT 5`).bind(now).all<{ title: string | null; at: number }>(),
	]);
	const oneEach = (rows: Session[]) => {
		const streams = new Map<string, Session>();
		for (const row of rows) {
			const had = streams.get(row.stream_id);
			// A stream that failed over has two sessions: it began with the first one
			streams.set(row.stream_id, had ? { ...had, started: Math.min(num(had.started), num(row.started)), peak: Math.max(num(had.peak), num(row.peak)) } : row);
		}
		return [...streams.values()];
	};
	const air = oneEach(onAir.results ?? []).sort((a, b) => num(b.peak) - num(a.peak) || num(a.started) - num(b.started));
	const listed = await Promise.all(air.slice(0, LIVE_LIST).map(async (s) => {
		const viewers = await countLiveViewers(env, s.stream_id);
		return { title: s.title || null, startedAt: num(s.started), viewers, peak: Math.max(num(s.peak), viewers ?? 0) };
	}));
	const airing = new Set(air.map((s) => s.stream_id));
	return {
		now: listed.sort((a, b) => (b.viewers ?? 0) - (a.viewers ?? 0)),
		live: air.length,
		next: (scheduled.results ?? []).filter((s) => s.title).map((s) => ({ title: s.title!, at: num(s.at) })),
		last: oneEach((recent.results ?? []).filter((s) => !airing.has(s.stream_id))).slice(0, 5).map((s) => ({ title: s.title || null, startedAt: num(s.started), endedAt: num(s.ended_at), peak: num(s.peak) })),
	};
}

export interface TopVideosWidget {
	/** Views of every video in the period, today with them */
	views: number;
	/** The last full days, and as many before them; today is in neither, as it is not over */
	compared: { count: number; previous: number };
	/** Per UTC day, oldest first, today last */
	daily: { day: string; count: number }[];
	/** Public videos only, most viewed first */
	videos: { id: string; title: string; isShort: boolean; views: number; compared: { count: number; previous: number } }[];
}

const TOP_VIDEOS = 10;
/** The most viewed looked up for their titles: some of them are not public. */
const TOP_CANDIDATES = 60;

export async function topVideosWidget(env: { SEARCH_DB: D1Database; NOTIFICATIONS_DB: D1Database }, days: number, now = Date.now()): Promise<TopVideosWidget> {
	const today = isoDay(now);
	const since = isoDay(now - days * DAY_MS);
	const before = isoDay(now - 2 * days * DAY_MS);
	// Named, the days one by one: left alone, SQLite takes the per-video index and reads every day there is
	const RANGE = `FROM analytics_daily INDEXED BY idx_analytics_daily_day_totals
		WHERE day IN (SELECT value FROM json_each(?)) AND entity_type = 'video' AND dim = '' AND metric IN ('views', 'watch_time', 'visits', 'clicks') AND metric = 'views'`;
	const views = env.NOTIFICATIONS_DB;
	const lastDays = (n: number) => Array.from({ length: n }, (_, i) => isoDay(now - (n - 1 - i) * DAY_MS));
	const [perDay, top] = await Promise.all([
		views.prepare(`SELECT day, SUM(value) AS n ${RANGE} GROUP BY day`).bind(JSON.stringify(lastDays(2 * days + 1))).all<{ day: string; n: number }>(),
		views.prepare(`SELECT entity_id AS id, SUM(value) AS n ${RANGE} GROUP BY entity_id ORDER BY n DESC, id LIMIT ${TOP_CANDIDATES}`).bind(JSON.stringify(lastDays(days))).all<{ id: string; n: number }>(),
	]);
	const count = new Map((perDay.results ?? []).map((r) => [r.day, num(r.n)]));
	const daily = lastDays(days).map((day) => ({ day, count: count.get(day) ?? 0 }));
	const candidates = top.results ?? [];
	const marks = candidates.map(() => '?').join(', ');
	const rows = candidates.length
		? (await env.SEARCH_DB.prepare(
			`SELECT o.id, o.title, o.is_short FROM content_ownership o JOIN search_videos v ON v.id = o.id AND v.visible = 1
			 WHERE o.kind = 'video' AND o.id IN (${marks}) AND ${PUBLIC} AND ${READY_SQL} AND (o.schedule_status IS NULL OR o.schedule_status = 'published')`,
		).bind(...candidates.map((c) => c.id)).all<{ id: string; title: string | null; is_short: number }>()).results ?? []
		: [];
	const shown = new Map(rows.filter((r) => r.title).map((r) => [r.id, r]));
	const listed = candidates.filter((c) => shown.has(c.id)).slice(0, TOP_VIDEOS);
	const full = listed.length
		? (await views.prepare(`SELECT entity_id AS id, SUM(CASE WHEN day >= ? THEN value ELSE 0 END) AS n, SUM(CASE WHEN day < ? THEN value ELSE 0 END) AS was
			FROM analytics_daily WHERE entity_type = 'video' AND dim = '' AND metric = 'views' AND entity_id IN (${listed.map(() => '?').join(', ')}) AND day >= ? AND day < ? GROUP BY entity_id`)
			.bind(since, since, ...listed.map((c) => c.id), before, today).all<{ id: string; n: number; was: number }>()).results ?? []
		: [];
	const compared = new Map(full.map((r) => [r.id, { count: num(r.n), previous: num(r.was) }]));
	const between = (from: string, to: string) => [...count].reduce((n, [day, c]) => (day >= from && day < to ? n + c : n), 0);
	return {
		views: daily.reduce((n, d) => n + d.count, 0),
		compared: { count: between(since, today), previous: between(before, since) },
		daily,
		videos: listed.map((c) => ({ id: c.id, title: shown.get(c.id)!.title!, isShort: shown.get(c.id)!.is_short === 1, views: num(c.n), compared: compared.get(c.id) ?? { count: 0, previous: 0 } })),
	};
}

export interface VisitsRange {
	/** Days that have visits */
	daily: { day: string; count: number }[];
	/** Of the days from `split` on, largest first */
	sources: { key: string; count: number }[];
	landing: { key: string; count: number }[];
	devices: { key: string; count: number }[];
}

/** Site visits of the days from..to, with where they came from, landed and on what device from `split` on. No host, country or campaign. */
export async function visitsRange(db: D1Database, from: string, to: string, split: string): Promise<VisitsRange> {
	const { results } = await db
		.prepare(
			`SELECT day, metric, dim, SUM(value) AS n FROM analytics_daily
			 WHERE entity_type = 'site' AND entity_id = 'videos' AND day BETWEEN ? AND ? AND metric IN ('visits', 'source', 'landing', 'device')
			 GROUP BY day, metric, dim`,
		)
		.bind(from, to)
		.all<{ day: string; metric: string; dim: string; n: number }>();
	const days = new Map<string, number>();
	const parts = { source: new Map<string, number>(), landing: new Map<string, number>(), device: new Map<string, number>() };
	for (const r of results ?? []) {
		if (r.metric === 'visits') days.set(r.day, (days.get(r.day) ?? 0) + num(r.n));
		else if (r.day >= split) {
			const part = parts[r.metric as keyof typeof parts];
			part.set(r.dim, (part.get(r.dim) ?? 0) + num(r.n));
		}
	}
	const top = (m: Map<string, number>, limit: number) => [...m].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([key, count]) => ({ key, count }));
	return { daily: [...days].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, count]) => ({ day, count })), sources: top(parts.source, 30), landing: top(parts.landing, 20), devices: top(parts.device, 5) };
}
