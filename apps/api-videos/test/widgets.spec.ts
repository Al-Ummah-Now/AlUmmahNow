/** The desktop widgets' live, top videos and visits (lib/widgets.ts): counts, and the titles of what is public only. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { liveWidget, topVideosWidget, visitsRange } from '../src/lib/widgets';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = Date.parse('2026-12-23T15:00:00Z');
const HOUR = 3_600_000;

const put = (d1: SqliteD1, table: string, row: Record<string, unknown>) =>
	d1.db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...(Object.values(row) as never[]));
const viewers = (counts: Record<string, number>) => ({
	idFromName: (name: string) => name,
	get: (id: string) => ({ fetch: async () => (id.replace('liveviewers:', '') in counts ? Response.json({ viewers: counts[id.replace('liveviewers:', '')] }) : new Response(null, { status: 500 })) }),
});

/** The processor's counters, as its migrations leave them */
function counters() {
	const d1 = new SqliteD1();
	const schema = readFileSync(join(__dirname, '..', '..', 'processor', 'migrations-notifications.schema.snapshot.sql'), 'utf8').split('\n');
	for (const line of schema.filter((l) => /^CREATE (TABLE|INDEX) .*analytics_daily/.test(l)).sort((a, b) => Number(a.startsWith('CREATE INDEX')) - Number(b.startsWith('CREATE INDEX')))) d1.db.exec(line);
	return d1;
}
const count = (d1: SqliteD1, type: string, id: string, day: string, metric: string, value: number, dim = '') => put(d1, 'analytics_daily', { entity_type: type, entity_id: id, day, metric, dim, value });

describe('live widget', () => {
	const stream = (d1: SqliteD1, id: string, over: Record<string, unknown> = {}) => put(d1, 'content_ownership', { kind: 'stream', id, title: `Title ${id}`, ...over });
	const session = (d1: SqliteD1, id: string, over: Record<string, unknown> = {}) => put(d1, 'live_sessions', { id, stream_id: id, provider: 'bunny', reason: 'r', status: 'live', created_at: NOW - HOUR, first_segment_at: NOW - HOUR, ...over });

	it('lists what is on air with its viewers, names only the public ones, and leaves tests out', async () => {
		const d1 = new SqliteD1();
		stream(d1, 'open');
		stream(d1, 'secret', { is_public: 0 });
		stream(d1, 'hidden', { is_hidden: 1 });
		for (const id of ['open', 'secret', 'hidden']) session(d1, id, { peak_viewers: 5 });
		session(d1, 'open-again', { stream_id: 'open', first_segment_at: NOW - 2 * HOUR, peak_viewers: 30 });
		session(d1, 'try', { is_test: 1 });
		const out = await liveWidget({ SEARCH_DB: d1 as never, VIEW_COUNTER: viewers({ open: 12, secret: 40 }) }, NOW);
		assert.equal(out.live, 3);
		assert.deepEqual(out.now, [
			{ title: null, startedAt: NOW - HOUR, viewers: 40, peak: 40 },
			{ title: 'Title open', startedAt: NOW - 2 * HOUR, viewers: 12, peak: 30 },
			{ title: null, startedAt: NOW - HOUR, viewers: null, peak: 5 },
		]);
		assert.doesNotMatch(JSON.stringify(out), /secret|hidden/);
	});

	it('says what is next and what was last', async () => {
		const d1 = new SqliteD1();
		stream(d1, 'soon', { status: 'scheduled' });
		stream(d1, 'later-private', { status: 'scheduled', is_public: 0 });
		stream(d1, 'past');
		for (const [id, at] of [['soon', NOW + HOUR], ['later-private', NOW + 60_000]] as const) put(d1, 'live_stream_metadata', { stream_id: id, status: 'scheduled', scheduled_start_at: at });
		session(d1, 'past', { status: 'ended', ended_at: NOW - 60_000, peak_viewers: 9 });
		const out = await liveWidget({ SEARCH_DB: d1 as never }, NOW);
		assert.deepEqual([out.live, out.now], [0, []]);
		assert.deepEqual(out.next, [{ title: 'Title soon', at: NOW + HOUR }]);
		assert.deepEqual(out.last, [{ title: 'Title past', startedAt: NOW - HOUR, endedAt: NOW - 60_000, peak: 9 }]);
	});
});

describe('top videos widget', () => {
	it('counts every view and names public, published videos only', async () => {
		const search = new SqliteD1();
		const views = counters();
		const video = (id: string, over: Record<string, unknown> = {}, visible = 1) => {
			put(search, 'content_ownership', { kind: 'video', id, title: `Title ${id}`, upload_status: 'ready', ...over });
			put(search, 'search_videos', { id, visible, payload: '{}' });
		};
		video('a');
		video('b', { is_short: 1 });
		video('unlisted', { is_public: 0 });
		video('hidden', { is_hidden: 1 });
		video('scheduled', { schedule_status: 'scheduled' });
		video('not-in-search', {}, 0);
		for (const id of ['unlisted', 'hidden', 'scheduled', 'not-in-search']) count(views, 'video', id, '2026-12-23', 'views', 100);
		count(views, 'video', 'a', '2026-12-23', 'views', 5);
		count(views, 'video', 'a', '2026-12-17', 'views', 2);
		count(views, 'video', 'a', '2026-12-16', 'views', 4);
		count(views, 'video', 'a', '2026-12-09', 'views', 50);
		count(views, 'video', 'a', '2026-12-08', 'views', 700);
		count(views, 'video', 'b', '2026-12-20', 'views', 9);
		count(views, 'video', 'b', '2026-12-20', 'watch_time', 900);
		count(views, 'channel', 'c', '2026-12-20', 'views', 9);
		const out = await topVideosWidget({ SEARCH_DB: search as never, NOTIFICATIONS_DB: views as never }, 7, NOW);
		assert.deepEqual([out.views, out.compared, out.daily.length, out.daily.at(-1)], [416, { count: 15, previous: 50 }, 7, { day: '2026-12-23', count: 405 }]);
		assert.deepEqual(out.videos, [
			{ id: 'b', title: 'Title b', isShort: true, views: 9, compared: { count: 9, previous: 0 } },
			{ id: 'a', title: 'Title a', isShort: false, views: 7, compared: { count: 6, previous: 50 } },
		]);
	});

	it('reads the days it shows, never every day there is', async () => {
		const search = new SqliteD1();
		const views = counters();
		views.trace = [];
		await topVideosWidget({ SEARCH_DB: search as never, NOTIFICATIONS_DB: views as never }, 30, NOW);
		assert.equal(views.trace.length, 2);
		for (const { sql, params } of views.trace) {
			const plan = (views.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as { detail: string }[]).map((r) => r.detail).join('\n');
			assert.match(plan, /idx_analytics_daily_day_totals \(day=\? AND entity_type=\?\)/);
		}
	});
});

describe('visits range', () => {
	it('sums the days, and the parts from the split on, with no host or country', async () => {
		const d1 = counters();
		count(d1, 'site', 'videos', '2026-12-10', 'visits', 4);
		count(d1, 'site', 'videos', '2026-12-10', 'source', 4, 'direct');
		count(d1, 'site', 'videos', '2026-12-20', 'visits', 6);
		count(d1, 'site', 'videos', '2026-12-20', 'source', 6, 'search:google');
		count(d1, 'site', 'videos', '2026-12-20', 'referrer_host', 6, 'someone.example');
		count(d1, 'site', 'videos', '2026-12-20', 'country', 6, 'EG');
		count(d1, 'site', 'videos', '2026-12-20', 'device', 6, 'phone');
		count(d1, 'site', 'videos', '2026-12-20', 'landing', 6, 'watch');
		assert.deepEqual(await visitsRange(d1 as never, '2026-12-01', '2026-12-23', '2026-12-15'), {
			daily: [{ day: '2026-12-10', count: 4 }, { day: '2026-12-20', count: 6 }],
			sources: [{ key: 'search:google', count: 6 }],
			landing: [{ key: 'watch', count: 6 }],
			devices: [{ key: 'phone', count: 6 }],
		});
	});
});
