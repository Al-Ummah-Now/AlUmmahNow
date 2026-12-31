/**
 * Discovery ranking end to end (wiki E07 "Discovery ranking"): the ranking job over a real
 * search index (node:sqlite with the search migrations, rows written by the real index sync)
 * and the notifications DB (the processor's migrations), then the rails served by the real
 * endpoints. The library is an admin bulk import with old original dates and no viewers:
 * the cold start the site has today.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { discoveryVisibilityEpochs, reconcileDiscoveryVisibility, recordDiscoveryWriter, withDiscoveryVisibilityWrites, syncOwnership, syncSearchDocument, VideoCategory } from '@al-ummah/shared-types';
import { readFileSync } from 'node:fs';
import { parseJsonc } from '../../../scripts/release/jsonc';
import { APPS } from '../../../scripts/release/apps';
import { SEED_ACCOUNTS } from '../../web/e2e/seed/seed-config';
import { MAX_PIN_SKIPS, runDiscoveryRank, readLastRun, isTestOwnerEmail, seedOwners, summarizePinSkips } from '../src/lib/ranking/job';
import { viewerCategoriesOn } from '../src/lib/viewer-categories';
import { encodeRailCursor, railPage } from '../src/lib/ranking/serve';
import { dedupeHome, DiscoveryHome, MIN_HOME_ITEMS } from '../src/endpoints/discovery/home';
import {
	HOME_SNAPSHOT_KEY,
	HOME_SNAPSHOT_MAX_AGE_MS,
	HOME_SNAPSHOT_TTL_MS,
	HOME_TTL,
	VIDEO_TTL,
	MAX_HOME_LIMIT,
	keepPinnedSlots,
	resetHomeCacheForTests,
} from '../src/lib/ranking/homeCache';
import { TrendingVideosSection } from '../src/endpoints/sections/trending';
import { PopularVideosSection } from '../src/endpoints/sections/popular';
import { TrendingGet } from '../src/endpoints/discovery/discovery';
import { SALT_KEY_PREFIX } from '../src/lib/ranking/viewer';
import { ROLLUP_SQL, ROLLUP_TIME_BOX_MS, ROLLUP_VIDEOS_PER_BATCH, rollupViewerDays } from '../src/lib/ranking/viewer-rollup';
import { MemoryBucket, buildApp, videoFixture } from './helpers';
import { withSearchSync } from '../src/lib/search/sync';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-11-21T12:00:00Z');
const CATEGORIES = Object.values(VideoCategory) as string[];

function video(i: number, overrides: Record<string, unknown> = {}) {
	return videoFixture({
		id: `v${String(i).padStart(3, '0')}`,
		title: `Video ${i}`,
		titleLocalized: { en: `Video ${i}`, ar: `مرئي ${i}` },
		userId: `owner${i % 6}`,
		channelId: `ch${i % 6}`,
		category: CATEGORIES[i % 3],
		thumbnailUrl: `https://img.test/${i}.jpg`,
		duration: 300 + i,
		// Imported this week, originally published years ago
		dateCreated: new Date(NOW - (i % 7) * DAY - i * 60_000).toISOString(),
		publishedAt: new Date(NOW - (400 + i) * DAY).toISOString(),
		uploadStatus: 'ready',
		isPublic: true,
		...overrides,
	});
}

async function library(n: number, overrides: (i: number) => Record<string, unknown> = () => ({})) {
	const search = new SqliteD1();
	const notifications = createSqliteD1();
	const videos: Record<string, any> = {};
	for (let i = 0; i < n; i++) {
		const v = video(i, overrides(i));
		videos[v.id] = v;
		await syncSearchDocument(search as never, 'video', v.id, v, { version: 1 });
	}
	const bucket = new MemoryBucket(videos);
	const env = { SEARCH_DB: search, NOTIFICATIONS_DB: notifications, videos: bucket } as any;
	return { search, notifications, env, videos: Object.values(videos) as any[] };
}

const visibilityPrefix = 'discovery/visibility/v1/';

async function readyWriters(settings: MemoryBucket) {
	for (const writer of ['admin-api', 'api-videos'] as const) {
		await recordDiscoveryWriter(settings, writer);
		settings.uploaded.set(visibilityPrefix + 'ready/' + writer, new Date(Date.now() - 120_001));
	}
}

/** Five disjoint category rails, 24 entries each. Four shown rails check exactly 96 candidates. */
async function categorySnapshot(overrides: (i: number) => Record<string, unknown> = () => ({}), stride = 1) {
	const { search, env, videos } = await library(120 * stride, overrides);
	const candidates = videos.filter((_, i) => i % stride === 0);
	for (const v of videos) await syncOwnership(search as never, 'video', v.id, v, Date.now(), 1);
	const rails = Array.from({ length: 5 }, (_, i) => ({
		key: 'categories', rail: 'top', category: String(i), scope: `cat:${i}`,
		meta: { rail: 'top', scope: `cat:${i}`, label: 'top', mode: 'top', items: 24, signalItems: 0, computedAt: new Date().toISOString() },
		entries: candidates.slice(i * 24, (i + 1) * 24).map((v, j) => ({ video: v, position: j + 1, reason: 'prior', score: 0 })),
	}));
	env.global_settings = new MemoryBucket();
	await readyWriters(env.global_settings);
	const epoch = await discoveryVisibilityEpochs(env.global_settings);
	const visibilityEpochs = Object.fromEntries(candidates.map((v) => [v.id, epoch(v.id)]));
	await env.global_settings.put(HOME_SNAPSHOT_KEY, JSON.stringify({ v: 1, order: ['categories'], generatedAt: Date.now(), rails, visibilityEpochs }));
	const rawVideos = env.videos as MemoryBucket;
	env.videos = withDiscoveryVisibilityWrites(env).videos;
	const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
	const request = async (language = 'en') => {
		const res = await app.request(`/api/discovery/home?limit=24&language=${language}`, {}, env);
		assert.equal(res.status, 200);
		const { data } = await res.json() as any;
		return data.rails.flatMap((rail: any) => rail.data.map((v: any) => v.id)) as string[];
	};
	return { env, search, request, rawVideos };
}

/** What admin-api does with every pin or exclusion write: a new curation revision */
let revisions = 0;
const bumpCuration = (search: SqliteD1) =>
	search.db
		.prepare("INSERT INTO search_meta (key, value, updated_at) VALUES ('discovery:curation-rev', ?, 0) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
		.run(`rev-${++revisions}`);

/** Runs `change` (an admin's write) each time the run reads the pins, the first `times` times. */
function duringRun(search: SqliteD1, change: (call: number) => void, times = 1) {
	const prepare = search.prepare.bind(search);
	let calls = 0;
	(search as any).prepare = (sql: string) => {
		const stmt = prepare(sql);
		if (!sql.includes('FROM discovery_pins WHERE (starts_at')) return stmt;
		const bind = stmt.bind.bind(stmt);
		(stmt as any).bind = (...values: unknown[]) => {
			const bound = bind(...values);
			const all = bound.all.bind(bound);
			(bound as any).all = async () => {
				const result = await all();
				calls += 1;
				if (calls <= times) {
					change(calls);
					bumpCuration(search);
				}
				return result;
			};
			return bound;
		};
		return stmt;
	};
	return { calls: () => calls };
}

const rails = (search: SqliteD1) =>
	search.db.prepare("SELECT rail, scope, mode, label, items, signal_items FROM discovery_rails WHERE scope = '' ORDER BY rail").all() as Array<{
		rail: string;
		mode: string;
		label: string;
		items: number;
		signal_items: number;
	}>;

describe('discovery ranking job', () => {
	it('with no viewers at all: every rail is filled and labelled for what it is', async () => {
		const { search, env } = await library(40);
		const summary = await runDiscoveryRank(env, NOW);
		assert.equal(summary.videos, 40);
		assert.equal(summary.eligible, 40);
		assert.equal(summary.engaged, 0);
		const byRail = Object.fromEntries(rails(search).map((r) => [r.rail, r]));
		// Trending without viewers says what it is: the newest uploads
		assert.equal(byRail['trending:week'].mode, 'new');
		assert.equal(byRail['trending:week'].label, 'new_this_week');
		assert.equal(byRail['trending:week'].signal_items, 0);
		assert.equal(byRail.popular.label, 'featured');
		assert.equal(byRail.top.mode, 'top');
		for (const r of Object.values(byRail)) assert.ok(r.items > 0, r.rail);
		// Language and category scopes exist too
		const scopes = (search.db.prepare("SELECT DISTINCT scope FROM discovery_rails").all() as Array<{ scope: string }>).map((s) => s.scope);
		assert.ok(scopes.includes('lang:ar') && scopes.includes('lang:en'));
		assert.ok(scopes.includes(`cat:${CATEGORIES[0]}`));
		assert.equal((await readLastRun(env))?.videos, 40);
	});

	it('a second run with nothing changed writes no rail items', async () => {
		const { search, env } = await library(30);
		const first = await runDiscoveryRank(env, NOW);
		assert.ok(first.written > 0);
		const second = await runDiscoveryRank(env, NOW + 60_000);
		assert.equal(second.written, 0);
		assert.equal(second.unchanged, first.written + first.unchanged);
		assert.ok(rails(search).length > 0);
	});

	it('an idle library rewrites no rail on the next hourly runs (freshness ages by the day, not the hour)', async () => {
		// Production on 2026-12-07: a bulk import about a day old, mixed completeness, no viewers.
		// Freshness against the exact hour reordered 53 of 66 rails every run (~15k D1 writes an hour).
		const { env } = await library(60, (i) => ({
			dateCreated: new Date(NOW - DAY - i * 17 * 60_000).toISOString(),
			publishedAt: new Date(NOW - (30 + i * 11) * DAY).toISOString(),
			description: i % 2 ? `About ${i}` : '',
			hasCaptions: i % 3 === 0,
			titleLocalized: i % 4 === 0 ? { en: `Video ${i}` } : { en: `Video ${i}`, ar: `مرئي ${i}` },
		}));
		const first = await runDiscoveryRank(env, NOW);
		assert.ok(first.written > 0);
		for (const hours of [1, 2, 3]) {
			const next = await runDiscoveryRank(env, NOW + hours * 60 * 60 * 1000);
			assert.equal(next.written, 0, `${next.written} of ${next.rails} rails rewritten ${hours}h later`);
			assert.equal(next.removed, 0);
		}
	});

	it('test and E2E accounts never reach a rail', async () => {
		const { search, env } = await library(24);
		assert.equal(isTestOwnerEmail('e2e+123-1-alice@e2e.alummahnow.net'), true);
		assert.equal(isTestOwnerEmail('test-signin-1@delivered.resend.dev'), true);
		assert.equal(isTestOwnerEmail('someone@example.com'), false);
		// owner1's videos belong to a run account (the ownership index: lib/search/ownership.ts)
		for (let i = 1; i < 24; i += 6) {
			search.db.prepare("INSERT OR REPLACE INTO content_ownership (kind, id, owner_id) VALUES ('video', ?, 'owner1')").run(`v${String(i).padStart(3, '0')}`);
		}
		search.db.prepare("INSERT INTO content_ownership (kind, id, email) VALUES ('profile', 'owner1', 'e2e+9-1-x@e2e.alummahnow.net') ON CONFLICT (kind, id) DO UPDATE SET email = excluded.email").run();
		const summary = await runDiscoveryRank(env, NOW);
		assert.equal(summary.excluded, 4);
		const ids = (search.db.prepare('SELECT DISTINCT video_id FROM discovery_rail_items').all() as Array<{ video_id: string }>).map((r) => r.video_id);
		assert.ok(ids.length > 0);
		assert.ok(ids.every((id) => Number(id.slice(1)) % 6 !== 1), 'a run account video is on a rail');
	});

	it('on QA and stage the listed seed owner ranks; another test account, and anywhere else, never', async () => {
		const SEED = 'qa-creator@delivered.resend.dev';
		const run = async (vars: Record<string, string>) => {
			const { search, env } = await library(24);
			// Everything on QA is the seed's: owner1 is the listed seed account, owner2 an unlisted test account
			for (const [owner, email] of [['owner1', SEED.toUpperCase()], ['owner2', 'qa-viewer@delivered.resend.dev']]) {
				search.db.prepare("INSERT INTO content_ownership (kind, id, email) VALUES ('profile', ?, ?) ON CONFLICT (kind, id) DO UPDATE SET email = excluded.email").run(owner, email);
			}
			for (let i = 0; i < 24; i++) search.db.prepare("INSERT OR REPLACE INTO content_ownership (kind, id, owner_id) VALUES ('video', ?, ?)").run(`v${String(i).padStart(3, '0')}`, i % 2 ? 'owner1' : 'owner2');
			const summary = await runDiscoveryRank({ ...env, ...vars }, NOW);
			const ids = (search.db.prepare('SELECT DISTINCT video_id FROM discovery_rail_items').all() as Array<{ video_id: string }>).map((r) => Number(r.video_id.slice(1)));
			return { summary, ids, items: rails(search).reduce((n, r) => n + r.items, 0) };
		};
		for (const vars of [{ SITES_ENV: 'qa', RANK_SEED_OWNERS: SEED }, { SITES_ENV: 'stage', ENVIRONMENT: 'stage', RANK_SEED_OWNERS: `someone@e2e.alummahnow.net, ${SEED}` }] as Array<Record<string, string>>) {
			const { summary, ids, items } = await run(vars);
			assert.equal(summary.eligible, 12);
			assert.ok(items > 0);
			assert.ok(ids.length > 0 && ids.every((i) => i % 2 === 1), 'only the listed owner ranks');
		}
		// Production drops them even when the list is set by mistake; unset and patterns list nobody
		for (const vars of [{ ENVIRONMENT: 'production', SITES_ENV: 'production', RANK_SEED_OWNERS: SEED }, { SITES_ENV: 'qa' }, { SITES_ENV: 'qa', RANK_SEED_OWNERS: '@delivered.resend.dev,*@delivered.resend.dev,delivered.resend.dev' }] as Array<Record<string, string>>) {
			const { summary, ids, items } = await run(vars);
			assert.equal(summary.eligible, 0);
			assert.equal(summary.excluded, 24);
			assert.deepEqual([ids, items], [[], 0]);
		}
	});

	it('the list is ignored unless the environment is explicitly QA or stage', () => {
		const RANK_SEED_OWNERS = 'qa-creator@delivered.resend.dev';
		for (const SITES_ENV of [undefined, '', ' qa', 'qa ', 'QA', 'stage\n', 'prod', 'production', ' production ', 'preview', 'local', 'staging']) {
			for (const ENVIRONMENT of [undefined, 'stage', 'qa', 'preview']) assert.equal(seedOwners({ RANK_SEED_OWNERS, SITES_ENV, ENVIRONMENT }).size, 0, `${SITES_ENV} / ${ENVIRONMENT}`);
		}
		for (const ENVIRONMENT of ['production', ' production ', 'Production']) assert.equal(seedOwners({ RANK_SEED_OWNERS, SITES_ENV: 'qa', ENVIRONMENT }).size, 0, ENVIRONMENT);
		for (const SITES_ENV of ['qa', 'stage']) assert.equal(seedOwners({ RANK_SEED_OWNERS, SITES_ENV }).size, 1);
	});

	it('the configs list exactly the seed’s creator on QA and stage, and nobody in production', () => {
		type Vars = Record<string, string>;
		type Config = { vars: Vars; env?: Record<string, { vars: Vars }> };
		const config = (file: string) => parseJsonc(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')) as Config;
		const main = config('wrangler.jsonc');
		const qa = config('wrangler.qa.jsonc');
		const creator = SEED_ACCOUNTS.find((a) => a.key === 'creator')!.email.split('@')[0];
		assert.deepEqual([...seedOwners(qa.vars)], [`${creator}@delivered.resend.dev`]);
		assert.deepEqual(Object.keys(main.env ?? {}), ['stage']);
		assert.deepEqual([...seedOwners(main.env!.stage.vars)], [`${creator}@e2e.alummahnow.net`]);
		assert.equal(main.vars.RANK_SEED_OWNERS, '');
		assert.equal(seedOwners({ ...main.vars, RANK_SEED_OWNERS: 'qa-creator@delivered.resend.dev' }).size, 0);
		// check:config refuses any other value in production
		const pinned = APPS.find((a) => a.app === 'api-videos')!.production.vars;
		assert.deepEqual([pinned?.RANK_SEED_OWNERS, pinned?.ENVIRONMENT, pinned?.SITES_ENV], ['', 'production', 'production']);
	});

	it('an admin exclusion keeps a channel off every rail', async () => {
		const { search, env } = await library(24);
		search.db.prepare("INSERT INTO discovery_exclusions (kind, target_id, created_by, created_at) VALUES ('channel', 'ch2', 'admin', 1)").run();
		await runDiscoveryRank(env, NOW);
		const ids = (search.db.prepare('SELECT DISTINCT video_id FROM discovery_rail_items').all() as Array<{ video_id: string }>).map((r) => r.video_id);
		assert.ok(ids.every((id) => Number(id.slice(1)) % 6 !== 2));
	});

	it('real viewers make Trending trending; owners and one-off views do not', async () => {
		const { search, notifications, env } = await library(30);
		const today = new Date(NOW).toISOString().slice(0, 10);
		// The processor writes these rows (lib/discovery-viewers.ts): one per distinct viewer per day
		const add = async (videoId: string, viewers: number) => {
			for (let k = 0; k < viewers; k++) {
				await notifications.prepare('INSERT OR IGNORE INTO discovery_viewers (day, video_id, viewer) VALUES (?, ?, ?)').bind(today, videoId, `a:${String(k).padStart(16, '0')}`).run();
			}
		};
		// Six videos with enough distinct viewers, one with two (never enough on its own)
		for (let i = 10; i < 16; i++) await add(`v0${i}`, 12 + i);
		await add('v020', 2);
		await runDiscoveryRank(env, NOW);
		const week = rails(search).find((r) => r.rail === 'trending:week')!;
		assert.equal(week.mode, 'trending');
		assert.equal(week.label, 'trending_this_week');
		assert.equal(week.signal_items, 6);
		const top = (search.db.prepare("SELECT video_id, reason FROM discovery_rail_items WHERE rail = 'trending:week' AND scope = '' ORDER BY position LIMIT 6").all() as Array<{ video_id: string }>).map((r) => r.video_id);
		assert.deepEqual([...top].sort(), ['v010', 'v011', 'v012', 'v013', 'v014', 'v015']);
	});

	it('removes viewer rows past the longest window and salts older than yesterday', async () => {
		const { search, notifications, env } = await library(10);
		await notifications.prepare('INSERT INTO discovery_viewers (day, video_id, viewer) VALUES (?, ?, ?)').bind('2026-01-01', 'v001', 'a:0000000000000000').run();
		await notifications.prepare('INSERT INTO discovery_viewers (day, video_id, viewer) VALUES (?, ?, ?)').bind('2026-11-20', 'v001', 'a:0000000000000000').run();
		for (const day of ['2026-11-18', '2026-11-20', '2026-11-21']) {
			search.db.prepare('INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, 0)').run(`${SALT_KEY_PREFIX}${day}`, 'x');
		}
		await runDiscoveryRank(env, NOW);
		const days = ((await notifications.prepare('SELECT day FROM discovery_viewers').all()) as any).results.map((r: any) => r.day);
		assert.deepEqual(days, ['2026-11-20']);
		const salts = (search.db.prepare("SELECT key FROM search_meta WHERE key LIKE 'discovery:salt:%' ORDER BY key").all() as Array<{ key: string }>).map((r) => r.key);
		assert.deepEqual(salts, [`${SALT_KEY_PREFIX}2026-11-20`, `${SALT_KEY_PREFIX}2026-11-21`]);
	});
});

describe('Popular viewer counts (D1-3a)', () => {
	const dayOf = (back: number) => new Date(NOW - back * DAY).toISOString().slice(0, 10);
	// Viewers for six videos over the last 40 days, the same every way the job is run
	async function seedViewers(notifications: ReturnType<typeof createSqliteD1>) {
		const insert = notifications.raw.prepare('INSERT OR IGNORE INTO discovery_viewers (day, video_id, viewer) VALUES (?, ?, ?)');
		for (let back = 0; back < 40; back++) {
			for (let i = 10; i < 16; i++) {
				const n = ((i * 7 + back * 3) % 11) + (i - 9) * 2;
				for (let k = 0; k < n; k++) insert.run(dayOf(back), `v0${i}`, `a:${String(back * 100 + k).padStart(16, '0')}`);
			}
		}
	}
	const railItems = (search: SqliteD1) =>
		search.db.prepare("SELECT rail, video_id, position, reason FROM discovery_rail_items WHERE scope = '' AND rail LIKE 'popular%' ORDER BY rail, position").all();

	it('Popular is the same before and after the closed days are moved into counts', async () => {
		const before = await library(30);
		await seedViewers(before.notifications);
		// The old behaviour: count raw rows only (no counts table yet)
		before.notifications.raw.exec('DROP TABLE discovery_viewer_days');
		await runDiscoveryRank(before.env, NOW);
		const expected = railItems(before.search);

		const after = await library(30);
		await seedViewers(after.notifications);
		const summary = await runDiscoveryRank(after.env, NOW);
		assert.deepEqual(railItems(after.search), expected);
		assert.equal(summary.viewerRollup?.timedOut, false);
		assert.ok((summary.viewerRollup?.days ?? 0) >= 38);
		// Only today and yesterday keep raw rows; everything older is one count per video and day
		const rawDays = (after.notifications.raw.prepare('SELECT DISTINCT day FROM discovery_viewers ORDER BY day').all() as { day: string }[]).map((r) => r.day);
		assert.deepEqual(rawDays, [dayOf(1), dayOf(0)]);
		const counts = after.notifications.raw.prepare('SELECT COUNT(*) AS n FROM discovery_viewer_days').get() as { n: number };
		assert.equal(counts.n, 38 * 6);
	});

	it('is idempotent, and a late view for a moved day is added by the next run', async () => {
		const { notifications } = await library(1);
		const d = dayOf(5);
		const insert = notifications.raw.prepare('INSERT OR IGNORE INTO discovery_viewers (day, video_id, viewer) VALUES (?, ?, ?)');
		for (let k = 0; k < 7; k++) insert.run(d, 'v001', `a:${String(k).padStart(16, '0')}`);
		await rollupViewerDays(notifications as never, NOW);
		await rollupViewerDays(notifications as never, NOW);
		const count = () => (notifications.raw.prepare('SELECT viewers FROM discovery_viewer_days WHERE day = ? AND video_id = ?').get(d, 'v001') as { viewers: number }).viewers;
		assert.equal(count(), 7);
		insert.run(d, 'v001', 'a:9999999999999999');
		await rollupViewerDays(notifications as never, NOW);
		assert.equal(count(), 8);
		assert.equal((notifications.raw.prepare('SELECT COUNT(*) AS n FROM discovery_viewers').get() as { n: number }).n, 0);
	});

	it('stops at its time box with every finished move kept; the next run goes on', async () => {
		const { notifications } = await library(1);
		const insert = notifications.raw.prepare('INSERT OR IGNORE INTO discovery_viewers (day, video_id, viewer) VALUES (?, ?, ?)');
		for (let v = 0; v < ROLLUP_VIDEOS_PER_BATCH * 3; v++) insert.run(dayOf(10), `v${String(v).padStart(4, '0')}`, 'a:0000000000000001');
		let t = 0;
		// Two batches inside the box, then out of time
		const clock = () => (t += ROLLUP_TIME_BOX_MS / 2.5);
		const first = await rollupViewerDays(notifications as never, NOW, clock);
		assert.equal(first.timedOut, true);
		const moved = (notifications.raw.prepare('SELECT COUNT(*) AS n FROM discovery_viewer_days').get() as { n: number }).n;
		const left = (notifications.raw.prepare('SELECT COUNT(*) AS n FROM discovery_viewers').get() as { n: number }).n;
		assert.equal(moved + left, ROLLUP_VIDEOS_PER_BATCH * 3, 'nothing lost or counted twice mid-way');
		assert.ok(moved > 0 && left > 0);
		const second = await rollupViewerDays(notifications as never, NOW);
		assert.equal(second.timedOut, false);
		assert.equal((notifications.raw.prepare('SELECT COUNT(*) AS n FROM discovery_viewers').get() as { n: number }).n, 0);
	});

	it('every rollup query seeks the primary key, never scans', () => {
		const notifications = createSqliteD1();
		for (const sql of Object.values(ROLLUP_SQL)) {
			const params = Math.max(0, ...[...sql.matchAll(/\?(\d)/g)].map((m) => Number(m[1])));
			const plan = (notifications.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(['2026-11-01', 'v', 50].slice(0, params) as never[])) as { detail: string }[]).map((r) => r.detail);
			for (const step of plan) assert.doesNotMatch(step, /^SCAN discovery_viewer(s|_days)$/, `${sql} → ${plan.join(' | ')}`);
		}
	});
});

describe('content-language trending (Explore)', () => {
	it('/api/trending?language=ar lists only Arabic videos', async () => {
		const { search, env } = await library(30, (i) => (i % 3 === 0 ? { title: `درس في التفسير رقم ${i}`, titleLocalized: { ar: `درس في التفسير رقم ${i}` }, description: 'شرح مبسط للآيات' } : {}));
		await runDiscoveryRank(env, NOW);
		const languages = search.db.prepare("SELECT DISTINCT v.language FROM discovery_rail_items r JOIN search_videos v ON v.id = r.video_id WHERE r.rail = 'trending:week' AND r.scope = 'only:ar'").all() as Array<{ language: string }>;
		assert.deepEqual(languages.map((l) => l.language), ['ar']);
		const app = buildApp((r: any) => r.get('/api/trending', TrendingGet));
		const body = (await (await app.request('/api/trending?period=week&language=ar&limit=50', {}, env)).json()) as any;
		assert.equal(body.data.length, 10);
		assert.ok(body.data.every((v: any) => Number(v.id.slice(1)) % 3 === 0));
		assert.equal(body.rail.label, 'new_this_week');
	});
});

describe('serving ranked rails', () => {
	it('pages are full and follow the keyset cursor to the end, with no repeats', async () => {
		const { env } = await library(60);
		await runDiscoveryRank(env, NOW);
		const seen: string[] = [];
		let cursor: string | undefined;
		for (let guard = 0; guard < 20; guard++) {
			const page = await railPage(env, { rail: 'new', scope: '', limit: 12, cursor });
			assert.ok(page);
			if (page.nextCursor) assert.equal(page.entries.length, 12);
			seen.push(...page.entries.map((e) => e.video.id));
			cursor = page.nextCursor;
			if (!cursor) break;
		}
		assert.equal(seen.length, 60);
		assert.equal(new Set(seen).size, 60);
	});

	it('a video made private since the run is skipped and the page stays full', async () => {
		const { env } = await library(30);
		await runDiscoveryRank(env, NOW);
		const first = await railPage(env, { rail: 'new', scope: '', limit: 10 });
		const hidden = first!.entries[2].video.id;
		const stored = JSON.parse(env.videos.store.get(hidden));
		env.videos.store.set(hidden, JSON.stringify({ ...stored, isPublic: false }));
		const again = await railPage(env, { rail: 'new', scope: '', limit: 10 });
		assert.equal(again!.entries.length, 10);
		assert.ok(!again!.entries.some((e) => e.video.id === hidden));
	});

	it('before any run the rails read as missing (callers keep their index query)', async () => {
		const { env } = await library(5);
		assert.equal(await railPage(env, { rail: 'new', scope: '', limit: 10 }), null);
	});

	it('section endpoints serve the rails with their label, localized titles included', async () => {
		const { env } = await library(40);
		await runDiscoveryRank(env, NOW);
		const app = buildApp((r: any) => {
			r.get('/api/sections/trending', TrendingVideosSection);
			r.get('/api/sections/popular', PopularVideosSection);
		});
		const res = await app.request('/api/sections/trending?limit=12&window=week', {}, env);
		assert.equal(res.status, 200, await res.clone().text());
		const body = (await res.json()) as any;
		assert.equal(body.data.length, 12);
		assert.equal(body.metadata.rail.label, 'new_this_week');
		assert.equal(body.data[0].titleLocalized.ar.startsWith('مرئي'), true);
		assert.ok(body.cursor);
		const popular = (await (await app.request('/api/sections/popular?limit=12', {}, env)).json()) as any;
		assert.equal(popular.metadata.rail.label, 'featured');
	});
});

describe('home rails', () => {
	it('reads R2 in the current request when an earlier snapshot read cannot settle', { timeout: 5_000 }, async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { env } = await library(40);
		env.global_settings = new MemoryBucket();
		await runDiscoveryRank(env, Date.now());
		resetHomeCacheForTests();
		const get = env.global_settings.get.bind(env.global_settings);
		let started!: () => void;
		let fail!: (error: Error) => void;
		const reading = new Promise<void>((resolve) => { started = resolve; });
		const pending = new Promise<never>((_, reject) => { fail = reject; });
		let firstRead = true;
		env.global_settings.get = async (key: string) => {
			if (key !== HOME_SNAPSHOT_KEY || !firstRead) return get(key);
			firstRead = false;
			started();
			return pending;
		};
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const first = app.request('/api/discovery/home', {}, env);
		try {
			await reading;
			const second = await Promise.race([
				app.request('/api/discovery/home', {}, env),
				new Promise<never>((_, reject) => {
					const timeout = setTimeout(() => reject(new Error('Second request waited on the first R2 read')), 500);
					t.after(() => clearTimeout(timeout));
				}),
			]);
			const body = (await second.json()) as any;
			assert.ok(body.data.rails.length > 0);
		} finally {
			fail(new Error('This promise was created by a request that has since ended, so it can never settle.'));
			await first;
		}
	});

	it('serves a concurrent cold request while the first D1 build is still pending', { timeout: 5_000 }, async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { env } = await library(40);
		await runDiscoveryRank(env, NOW);
		env.global_settings = new MemoryBucket();
		const readVideo = env.videos.get.bind(env.videos);
		let started!: () => void;
		let release!: () => void;
		const reading = new Promise<void>((resolve) => { started = resolve; });
		const paused = new Promise<void>((resolve) => { release = resolve; });
		env.videos.get = async (id: string) => {
			started();
			await paused;
			return readVideo(id);
		};
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const first = app.request('/api/discovery/home', {}, env);
		try {
			await reading;
			const second = await Promise.race([
				app.request('/api/discovery/home', {}, env),
				new Promise<never>((_, reject) => {
					const timeout = setTimeout(() => reject(new Error('Second request waited on the first build')), 500);
					t.after(() => clearTimeout(timeout));
				}),
			]);
			assert.equal(second.status, 200);
			assert.equal(second.headers.get('Cache-Control'), 'no-store');
		} finally {
			release();
			assert.equal((await first).status, 200);
		}
	});

	it('with no viewers the home page has no repeated videos or headings', async () => {
		const { env } = await library(80);
		await runDiscoveryRank(env, NOW);
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const videoReads = new Map<string, number>();
		const getVideo = env.videos.get.bind(env.videos);
		env.videos.get = (id: string) => {
			videoReads.set(id, (videoReads.get(id) ?? 0) + 1);
			return getVideo(id);
		};
		const channelReads: string[] = [];
		env.channels = { get: async (id: string) => {
			channelReads.push(id);
			return null;
		} };
		const res = await app.request('/api/discovery/home?limit=8&language=en', {}, env);
		assert.equal(res.status, 200, await res.clone().text());
		const { data } = (await res.json()) as any;
		assert.ok(data.rails.length >= 2);
		const ids = data.rails.flatMap((r: any) => r.data.map((v: any) => v.id));
		assert.equal(new Set(ids).size, ids.length);
		assert.ok(videoReads.size >= ids.length);
		assert.ok([...videoReads.values()].every((count) => count === 1));
		const displayedChannels = new Set(data.rails.flatMap((r: any) => r.data.map((v: any) => v.channelId)));
		assert.deepEqual(channelReads.sort(), [...displayedChannels].sort());
		const headings = data.rails.filter((r: any) => r.key !== 'categories').map((r: any) => r.info.label);
		assert.equal(new Set(headings).size, headings.length);
		for (const r of data.rails) assert.ok(r.data.length >= MIN_HOME_ITEMS);
	});

	it('reuses cached public cards across limits and returns a partial feed after an R2 failure', async (t) => {
		const { env } = await library(80);
		await runDiscoveryRank(env, NOW);
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const cache = new Map<string, Response>();
		const previousCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
		Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
			match: async (key: string) => cache.get(key)?.clone(),
			put: async (key: string, value: Response) => { cache.set(key, value); },
		} } });
		t.after(() => {
			if (previousCaches) Object.defineProperty(globalThis, 'caches', previousCaches);
			else Reflect.deleteProperty(globalThis, 'caches');
		});
		const get = env.videos.get.bind(env.videos);
		let reads = 0;
		env.videos.get = (id: string) => { reads++; return get(id); };
		const first = await app.request('/api/discovery/home?limit=8', {}, env);
		assert.equal(first.status, 200);
		const coldReads = reads;
		assert.ok(coldReads > 0);
		reads = 0;
		const second = await app.request('/api/discovery/home?limit=4', {}, env);
		assert.equal(second.status, 200);
		assert.equal(reads, 0);
		const { data } = await second.json() as any;
		assert.ok(data.rails.length > 0);

		cache.clear();
		const failedId = data.rails[0].data[0].id;
		env.videos.get = async (id: string) => {
			if (id === failedId) throw new Error('Network connection lost.');
			return get(id);
		};
		const degraded = await app.request('/api/discovery/home?limit=4', {}, env);
		assert.equal(degraded.status, 200);
		assert.equal(degraded.headers.get('Cache-Control'), 'no-store');
		const partial = await degraded.json() as any;
		assert.ok(partial.data.rails.length > 0);
		assert.ok(partial.data.rails.every((rail: any) => rail.data.every((video: any) => video.id !== failedId)));
	});

	it('the admin order and switches decide the rails', async () => {
		const { search, env } = await library(80);
		await runDiscoveryRank(env, NOW);
		search.db.exec("INSERT INTO discovery_home_rails (rail, position, enabled, updated_at) VALUES ('new', 1, 1, 0), ('featured', 2, 0, 0), ('trending', 3, 1, 0), ('popular', 4, 1, 0), ('categories', 5, 0, 0)");
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const { data } = (await (await app.request('/api/discovery/home?limit=8', {}, env)).json()) as any;
		assert.equal(data.rails[0].key, 'new');
		assert.ok(!data.rails.some((r: any) => r.key === 'featured' || r.key === 'categories'));
	});

	it('category rails carry the category name in both languages', async () => {
		const { env } = await library(120);
		await runDiscoveryRank(env, NOW);
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const { data } = (await (await app.request('/api/discovery/home?limit=4', {}, env)).json()) as any;
		const categoryRails = data.rails.filter((r: any) => r.key === 'categories');
		assert.ok(categoryRails.length > 0);
		for (const r of categoryRails) {
			assert.ok(r.categoryLabel?.en && r.categoryLabel?.ar, JSON.stringify(r.categoryLabel));
			assert.notEqual(r.categoryLabel.en, r.categoryLabel.ar);
		}
	});

	it('admin pins show in their home slots: an old video, an imported one, and one an earlier rail also ranks (owner, 2026-12-10)', async () => {
		const { search, env } = await library(80, (i) =>
			i === 70
				? // Old: arrived years ago
					{ title: 'Old', dateCreated: new Date(NOW - 1200 * DAY).toISOString(), publishedAt: new Date(NOW - 3000 * DAY).toISOString() }
				: i === 71
					? // Imported from YouTube: no thumbnail in the index yet, duration unknown
						{ title: 'youtube video #abc', thumbnailUrl: '', duration: 0, dateCreated: new Date(NOW - 600 * DAY).toISOString(), publishedAt: new Date(NOW - 2500 * DAY).toISOString() }
					: {},
		);
		// Home shows Featured, then New
		search.db.exec("INSERT INTO discovery_home_rails (rail, position, enabled, updated_at) VALUES ('featured', 1, 1, 0), ('new', 2, 1, 0), ('trending', 3, 0, 0), ('popular', 4, 0, 0), ('categories', 5, 0, 0)");
		await runDiscoveryRank(env, NOW);
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const home = async (language: 'en' | 'ar') => ((await (await app.request(`/api/discovery/home?limit=8&language=${language}`, {}, env)).json()) as any).data.rails as any[];
		// A video the Featured rail (shown before New) lists first
		const before = await home('en');
		const featuredFirst = before.find((r) => r.key === 'featured').data[0].id as string;
		const insert = search.db.prepare('INSERT INTO discovery_pins (id, rail, kind, target_id, position, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
		insert.run('p-old', 'new', 'video', 'v070', 1, 'admin', NOW, 'admin', NOW);
		insert.run('p-dup', 'new', 'video', featuredFirst, 3, 'admin', NOW, 'admin', NOW);
		insert.run('p-yt', 'featured', 'video', 'v071', 2, 'admin', NOW, 'admin', NOW);
		const summary = await runDiscoveryRank(env, NOW + 60_000);
		assert.equal(summary.pinSkips, undefined, JSON.stringify(summary.pinSkips));
		resetHomeCacheForTests();
		for (const language of ['en', 'ar'] as const) {
			const rails = await home(language);
			const fresh = rails.find((r) => r.key === 'new');
			const featured = rails.find((r) => r.key === 'featured');
			assert.equal(fresh.data[0].id, 'v070', `${language}: the old video in New's first slot`);
			assert.equal(fresh.data[2].id, featuredFirst, `${language}: the pinned video in New's third slot`);
			assert.equal(featured.data[1].id, 'v071', `${language}: the imported video in Featured's second slot`);
			assert.ok(!featured.data.some((v: any) => v.id === featuredFirst), 'shown once, in the rail it is pinned to');
			const ids = rails.flatMap((r) => r.data.map((v: any) => v.id));
			assert.equal(new Set(ids).size, ids.length, 'no video repeats');
		}
	});

	it('a pin a rail cannot place is listed in the run summary with its reason', async () => {
		const { search, env } = await library(30, (i) => (i === 5 ? { isShort: true, duration: 45, width: 1080, height: 1920 } : {}));
		const insert = search.db.prepare('INSERT INTO discovery_pins (id, rail, kind, target_id, position, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
		insert.run('p-short', 'new', 'video', 'v005', 1, 'admin', NOW, 'admin', NOW);
		insert.run('p-cat', `category:${CATEGORIES[1]}`, 'video', 'v000', 1, 'admin', NOW, 'admin', NOW); // v000 is in CATEGORIES[0]
		const summary = await runDiscoveryRank(env, NOW);
		const byPin = Object.fromEntries((summary.pinSkips ?? []).map((p) => [p.pinId, p]));
		assert.equal(byPin['p-short']?.reason, 'short');
		assert.deepEqual(byPin['p-short']?.rails.sort(), ['new', 'new@lang:ar', 'new@lang:en']);
		assert.equal(byPin['p-cat']?.reason, 'category');
		assert.equal(byPin['p-cat']?.pin, `category:${CATEGORIES[1]}`);
		assert.deepEqual((await readLastRun(env))?.pinSkips?.map((p) => p.pinId).sort(), ['p-cat', 'p-short']);
	});

	it('a pin saved while a run ranks is in that run’s rails (its "rank soon" found the run and queued none)', async () => {
		const { search, env } = await library(30);
		const prepare = search.prepare.bind(search);
		let saved = false;
		(search as any).prepare = (sql: string) => {
			const stmt = prepare(sql);
			if (saved || !sql.includes('FROM discovery_pins WHERE (starts_at')) return stmt;
			const bind = stmt.bind.bind(stmt);
			(stmt as any).bind = (...values: unknown[]) => {
				const bound = bind(...values);
				const all = bound.all.bind(bound);
				(bound as any).all = async () => {
					const result = await all();
					// The admin pins right after this run read the pins
					saved = true;
					search.db
						.prepare('INSERT INTO discovery_pins (id, rail, kind, target_id, position, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
						.run('p-late', 'new', 'video', 'v029', 1, 'admin', NOW, 'admin', NOW);
					bumpCuration(search);
					return result;
				};
				return bound;
			};
			return stmt;
		};
		const summary = await runDiscoveryRank(env, NOW);
		assert.equal(summary.rebuilt, true);
		const first = search.db.prepare("SELECT video_id, reason FROM discovery_rail_items WHERE rail = 'new' AND scope = '' AND position = 1").get() as any;
		assert.deepEqual([first.video_id, first.reason], ['v029', 'pinned']);
	});

	it('pins on a category no video has yet are listed as skipped, and no empty rail is written for it', async () => {
		const { search, env } = await library(30);
		const insert = search.db.prepare('INSERT INTO discovery_pins (id, rail, kind, target_id, position, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
		insert.run('p-cat-video', 'category:brand-new', 'video', 'v001', 1, 'admin', NOW, 'admin', NOW);
		insert.run('p-cat-channel', 'category:brand-new', 'channel', 'ch1', 2, 'admin', NOW, 'admin', NOW);
		insert.run('p-cat-gone', 'category:brand-new', 'video', 'no-such-video', 3, 'admin', NOW, 'admin', NOW);
		const summary = await runDiscoveryRank(env, NOW);
		const skip = (id: string) => summary.pinSkips?.find((p) => p.pinId === id);
		assert.deepEqual([skip('p-cat-video')?.reason, skip('p-cat-video')?.rails], ['category', ['top@cat:brand-new', 'new@cat:brand-new']]);
		assert.equal(skip('p-cat-channel')?.reason, 'no_video');
		assert.equal(skip('p-cat-gone')?.reason, 'not_published');
		assert.equal((search.db.prepare("SELECT COUNT(*) AS n FROM discovery_rails WHERE scope = 'cat:brand-new'").get() as any).n, 0);
	});

	it('an exclusion saved while a run ranks: the run ranks again without the video, and counts both passes', async () => {
		const { search, env } = await library(30);
		// The video New lists first, from a run before
		await runDiscoveryRank(env, NOW - 60_000);
		const top = (search.db.prepare("SELECT video_id FROM discovery_rail_items WHERE rail = 'new' AND scope = '' AND position = 1").get() as any).video_id as string;
		// Make the next run rewrite every rail: a new video comes first in New
		search.db.exec("UPDATE discovery_rails SET hash = 'stale'");
		const prepare = search.prepare.bind(search);
		let saved = false;
		(search as any).prepare = (sql: string) => {
			const stmt = prepare(sql);
			if (saved || !sql.includes('FROM discovery_pins WHERE (starts_at')) return stmt;
			const bind = stmt.bind.bind(stmt);
			(stmt as any).bind = (...values: unknown[]) => {
				const bound = bind(...values);
				const all = bound.all.bind(bound);
				(bound as any).all = async () => {
					const result = await all();
					// The admin keeps the video off every rail right after this run read the videos
					saved = true;
					search.db.prepare('INSERT INTO discovery_exclusions (kind, target_id, reason, created_by, created_at) VALUES (?, ?, ?, ?, ?)').run('video', top, null, 'admin', NOW);
					bumpCuration(search);
					return result;
				};
				return bound;
			};
			return stmt;
		};
		const summary = await runDiscoveryRank(env, NOW);
		assert.equal(summary.rebuilt, true);
		const listed = search.db.prepare('SELECT COUNT(*) AS n FROM discovery_rail_items WHERE video_id = ?').get(top) as any;
		assert.equal(listed.n, 0, 'the excluded video is on no rail');
		assert.equal(summary.excluded, 1);
		// First pass rewrote every rail (stale hashes), the second some of them again: each rail counts once
		assert.equal(summary.written, summary.rails, `written ${summary.written} counts each rail once (rails ${summary.rails})`);
		assert.equal(summary.unchanged, 0);
	});

	it('dedupeHome keeps a pinned video in the rail and slot it is pinned to', () => {
		let pos = 0;
		const entry = (id: string, reason = 'fresh') => ({ video: { id } as any, position: ++pos, reason, score: 1 });
		const meta = (label: string) => ({ rail: 'new' as const, scope: '', mode: 'new' as const, label: label as any, items: 6, signalItems: 0, computedAt: '' });
		const out = dedupeHome(
			[
				{ key: 'featured', rail: 'featured', page: { meta: meta('featured'), entries: ['a', 'b', 'c', 'd', 'e'].map((id) => entry(id)) } },
				// New: b (also in Featured) at 1, the pin of a at slot 2
				{ key: 'new', rail: 'new', page: { meta: meta('new_this_week'), entries: (() => { pos = 0; return [entry('b'), entry('a', 'pinned'), ...['f', 'g', 'h', 'i'].map((id) => entry(id))]; })() } },
			],
			12,
		);
		assert.deepEqual(out.map((r) => r.videos.map((e) => e.video.id)), [['b', 'c', 'd', 'e'], ['f', 'a', 'g', 'h', 'i']]);
	});

	it('dedupeHome gives a pin to a rail that shows because an earlier one dropped out (heading freed, category moved up)', () => {
		const entry = (id: string, reason = 'fresh', position?: number) => ({ video: { id } as any, position: position ?? 1, reason, score: 1 });
		const meta = (label: string) => ({ rail: 'new' as const, scope: '', mode: 'new' as const, label: label as any, items: 6, signalItems: 0, computedAt: '' });
		// Trending fell back to "New this week" but repeats Recommended, so it drops out; New (same heading) shows instead, with its pin
		const out = dedupeHome(
			[
				{ key: 'featured', rail: 'featured', page: { meta: meta('featured'), entries: ['x', 'p', 'q', 'r', 's'].map((id) => entry(id)) } },
				{ key: 'trending', rail: 'trending:week', page: { meta: meta('new_this_week'), entries: ['p', 'q', 'r', 's', 't'].map((id) => entry(id)) } },
				{ key: 'new', rail: 'new', page: { meta: meta('new_this_week'), entries: [entry('x', 'pinned', 1), ...['f', 'g', 'h', 'i'].map((id, i) => entry(id, 'fresh', i + 2))] } },
			],
			12,
		);
		assert.deepEqual(out.map((r) => [r.key, r.videos.map((e) => e.video.id)]), [['featured', ['p', 'q', 'r', 's']], ['new', ['x', 'f', 'g', 'h', 'i']]]);

		// A pin in a rail that drops out (thin) does not take the video from a rail that shows
		const thin = dedupeHome(
			[
				{ key: 'featured', rail: 'featured', page: { meta: meta('featured'), entries: ['x', 'p', 'q', 'r', 's'].map((id) => entry(id)) } },
				{ key: 'new', rail: 'new', page: { meta: meta('new_this_week'), entries: [entry('x', 'pinned', 1), ...['p', 'q', 'r'].map((id, i) => entry(id, 'fresh', i + 2))] } },
			],
			12,
		);
		assert.deepEqual(thin.map((r) => [r.key, r.videos.map((e) => e.video.id)]), [['featured', ['x', 'p', 'q', 'r', 's']]]);

		// Five category rails: the fifth is not shown, so its pin leaves the video where it ranks
		const cat = (n: number, ids: string[], pinned?: string) => ({
			key: 'categories' as const,
			rail: 'top' as const,
			category: `c${n}`,
			page: { meta: meta('top'), entries: [...(pinned ? [entry(pinned, 'pinned', 1)] : []), ...ids.map((id, i) => entry(id, 'fresh', i + 2))] },
		});
		const five = dedupeHome(
			[cat(1, ['x', 'a1', 'a2', 'a3', 'a4']), cat(2, ['b0', 'b1', 'b2', 'b3']), cat(3, ['c0', 'c1', 'c2', 'c3']), cat(4, ['d0', 'd1', 'd2', 'd3']), cat(5, ['e1', 'e2', 'e3'], 'x')],
			12,
		);
		assert.deepEqual(five[0].videos.map((e) => e.video.id), ['x', 'a1', 'a2', 'a3', 'a4']);
		// The first category is thin once its repeats go: the fifth moves up and shows its pin
		const moved = dedupeHome(
			[
				{ key: 'featured', rail: 'featured', page: { meta: meta('featured'), entries: ['a1', 'a2', 'a3', 'a4', 'x'].map((id) => entry(id)) } },
				cat(1, ['a1', 'a2', 'a3', 'a4']),
				cat(2, ['b0', 'b1', 'b2', 'b3']),
				cat(3, ['c0', 'c1', 'c2', 'c3']),
				cat(4, ['d0', 'd1', 'd2', 'd3']),
				cat(5, ['e1', 'e2', 'e3'], 'x'),
			],
			12,
		);
		const shown = moved.filter((r) => r.key === 'categories').slice(0, 4);
		assert.equal(shown.at(-1)!.category, 'c5');
		assert.equal(shown.at(-1)!.videos[0].video.id, 'x', 'the moved-up category shows its pin');
	});

	it('dedupeHome does not reserve a pin past the rail\'s end: the earlier rail keeps the video', () => {
		const entry = (id: string, reason = 'fresh', position = 1) => ({ video: { id } as any, position, reason, score: 1 });
		const meta = (label: string) => ({ rail: 'new' as const, scope: '', mode: 'new' as const, label: label as any, items: 6, signalItems: 0, computedAt: '' });
		const out = dedupeHome(
			[
				{ key: 'featured', rail: 'featured', page: { meta: meta('featured'), entries: ['x', 'a', 'b', 'c'].map((id) => entry(id)) } },
				// The pin is 4th in the stored list (the head was trimmed) but its slot is 14, past a 12-video row
				{ key: 'new', rail: 'new', page: { meta: meta('new_this_week'), entries: [entry('e', 'fresh', 11), entry('f', 'fresh', 12), entry('g', 'fresh', 13), entry('x', 'pinned', 14), entry('h', 'fresh', 15)] } },
			],
			12,
		);
		assert.deepEqual(out[0].videos.map((e) => e.video.id), ['x', 'a', 'b', 'c']);
	});

	it('the mid-run reload happens once: a change during the second pass waits for the next run', async () => {
		const { search, env } = await library(30);
		const insert = search.db.prepare('INSERT INTO discovery_pins (id, rail, kind, target_id, position, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
		const hook = duringRun(search, (call) => insert.run(`p-mid-${call}`, 'new', 'video', `v02${call}`, call, 'admin', NOW, 'admin', NOW), 5);
		const summary = await runDiscoveryRank(env, NOW);
		assert.equal(summary.rebuilt, true);
		assert.equal(hook.calls(), 2, 'pins read twice: the first pass and one rebuild');
		const pinned = search.db.prepare("SELECT video_id FROM discovery_rail_items WHERE rail = 'new' AND scope = '' AND reason = 'pinned' ORDER BY position").all() as any[];
		assert.deepEqual(pinned.map((r) => r.video_id), ['v021'], 'the pin saved during the rebuild waits for the next run');
	});

	it('an exclusion removed mid-run brings the video back; a test account\'s videos stay out', async () => {
		const { search, env } = await library(30);
		// v000 belongs to a test account; v005 an admin excluded
		search.db.prepare("INSERT OR REPLACE INTO content_ownership (kind, id, owner_id) VALUES ('video', 'v000', 'tester')").run();
		search.db.prepare("INSERT INTO content_ownership (kind, id, email) VALUES ('profile', 'tester', 'e2e+1-1-t@e2e.alummahnow.net') ON CONFLICT (kind, id) DO UPDATE SET email = excluded.email").run();
		search.db.prepare('INSERT INTO discovery_exclusions (kind, target_id, reason, created_by, created_at) VALUES (?, ?, ?, ?, ?)').run('video', 'v005', null, 'admin', NOW);
		duringRun(search, () => search.db.prepare("DELETE FROM discovery_exclusions WHERE kind = 'video' AND target_id = 'v005'").run());
		const summary = await runDiscoveryRank(env, NOW);
		assert.equal(summary.rebuilt, true);
		const on = (id: string) => (search.db.prepare('SELECT COUNT(*) AS n FROM discovery_rail_items WHERE video_id = ?').get(id) as any).n;
		assert.ok(on('v005') > 0, 'allowed again: back on the rails');
		assert.equal(on('v000'), 0, 'the test account\'s video stays off');
		assert.equal(summary.excluded, 1);
	});

	it('home pagination preserves continuation into an unchecked snapshot tail so page 2 still reaches a live pin at position 21', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { search, env } = await library(40);
		env.global_settings = new MemoryBucket();
		// Pin v035 at position 21 on `new` (just past the limit=12 + HOME_OVERFETCH=8 = 20 revalidation head)
		search.db
			.prepare('INSERT INTO discovery_pins (id, rail, kind, target_id, position, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
			.run('p-tail-21', 'new', 'video', 'v035', 21, 'admin', NOW, 'admin', NOW);
		await runDiscoveryRank(env, NOW);

		// Build a 32-entry `new` snapshot whose first 8 videos duplicate Featured so `new` displays positions 9..20 (all checked head entries)
		const featuredIds = Array.from({ length: 8 }, (_, i) => `v00${i}`);
		const newIds = [...featuredIds, ...Array.from({ length: 12 }, (_, i) => `v0${String(i + 8).padStart(2, '0')}`), 'v035', ...Array.from({ length: 11 }, (_, i) => `v0${String(i + 20).padStart(2, '0')}`)];
		const entry = (id: string, position: number, reason = 'fresh') => ({ video: { id, title: id, channelId: 'ch1', isPublic: true }, position, reason, score: 100 - position });
		// Align D1 `discovery_rail_items` for `new` (scope '') with the snapshot so following the cursor reads the same positions
		search.db.prepare("DELETE FROM discovery_rail_items WHERE rail = 'new' AND scope = ''").run();
		const insertItem = search.db.prepare("INSERT INTO discovery_rail_items (rail, scope, position, video_id, score, reason) VALUES ('new', '', ?, ?, ?, ?)");
		newIds.forEach((id, idx) => insertItem.run(idx + 1, id, 100 - (idx + 1), id === 'v035' ? 'pinned' : 'fresh'));
		const freshNowMs = Date.now();
		const freshNow = new Date(freshNowMs).toISOString();
		const snapshot = {
			v: 1 as const,
			generatedAt: freshNowMs,
			order: ['featured', 'new'],
			rails: [
				{
					key: 'featured',
					rail: 'featured',
					scope: '',
					meta: { rail: 'featured', scope: '', mode: 'top', label: 'featured', items: featuredIds.length, signalItems: featuredIds.length, computedAt: freshNow },
					entries: featuredIds.map((id, i) => entry(id, i + 1, 'top')),
					nextCursor: undefined,
				},
				{
					key: 'new',
					rail: 'new',
					scope: '',
					meta: { rail: 'new', scope: '', mode: 'new', label: 'new_this_week', items: newIds.length, signalItems: 0, computedAt: freshNow },
					entries: newIds.map((id, i) => entry(id, i + 1, id === 'v035' ? 'pinned' : 'fresh')),
					nextCursor: encodeRailCursor(32),
				},
			],
		};
		await env.global_settings.put(HOME_SNAPSHOT_KEY, JSON.stringify(snapshot));
		resetHomeCacheForTests();

		const app = buildApp((r: any) => {
			r.get('/api/discovery/home', DiscoveryHome);
		});
		const homeRes = await app.request('/api/discovery/home?limit=12', {}, env);
		assert.equal(homeRes.status, 200);
		const homeBody = (await homeRes.json()) as any;
		const newRail = homeBody.data.rails.find((r: any) => r.key === 'new');
		assert.ok(newRail, 'new rail present');
		assert.equal(newRail.data.length, 12);
		assert.ok(newRail.cursor, 'new rail returns a continuation cursor');
		assert.notEqual(newRail.cursor, encodeRailCursor(32), 'cursor must not skip unchecked tail positions 21..32');

		const page2 = await railPage(env, { rail: 'new', scope: '', limit: 12, cursor: newRail.cursor });
		assert.ok(page2, 'page 2 resolved from cursor');
		assert.equal(page2.entries[0]?.video.id, 'v035', 'page 2 starts right at the live pin at position 21');
		assert.equal(page2.entries[0]?.reason, 'pinned');
	});

	it('when a mid-run admin write triggers a reload, a scheduled pin whose start time elapsed during the run is also placed', async () => {
		const { search, env } = await library(30);
		// Starts a moment after the run began (now + elapsed reaches it when an admin write triggers the reload)
		search.db
			.prepare('INSERT INTO discovery_pins (id, rail, kind, target_id, position, starts_at, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
			.run('p-soon', 'new', 'video', 'v027', 1, NOW + 1, 'admin', NOW, 'admin', NOW);
		duringRun(search, () => {
			const until = Date.now() + 5;
			while (Date.now() < until) {
				// let the run's clock pass the start time while an admin write bumps curation revision
			}
		});
		const summary = await runDiscoveryRank(env, NOW);
		assert.equal(summary.rebuilt, true);
		const first = search.db.prepare("SELECT video_id, reason FROM discovery_rail_items WHERE rail = 'new' AND scope = '' AND position = 1").get() as any;
		assert.deepEqual([first.video_id, first.reason], ['v027', 'pinned']);
	});

	it('without a mid-run admin write, a scheduled pin that starts mid-run waits for the next run (no extra rebuild)', async () => {
		const { search, env } = await library(30);
		search.db
			.prepare('INSERT INTO discovery_pins (id, rail, kind, target_id, position, starts_at, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
			.run('p-quiet-soon', 'new', 'video', 'v027', 1, NOW + 1, 'admin', NOW, 'admin', NOW);
		const summary = await runDiscoveryRank(env, NOW);
		assert.equal(summary.rebuilt, undefined);
		const pinned = search.db.prepare("SELECT video_id FROM discovery_rail_items WHERE rail = 'new' AND scope = '' AND reason = 'pinned'").all() as any[];
		assert.equal(pinned.length, 0);
	});

	it('two pins on one slot: the newest change takes it, the other moves down one', async () => {
		const { search, env } = await library(30);
		const insert = search.db.prepare('INSERT INTO discovery_pins (id, rail, kind, target_id, position, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
		insert.run('p-old', 'new', 'video', 'v021', 1, 'admin', NOW - 2 * DAY, 'admin', NOW - 2 * DAY);
		insert.run('p-new', 'new', 'video', 'v022', 1, 'admin', NOW - 3 * DAY, 'admin', NOW - DAY);
		await runDiscoveryRank(env, NOW);
		const rows = search.db.prepare("SELECT video_id, position FROM discovery_rail_items WHERE rail = 'new' AND scope = '' AND reason = 'pinned' ORDER BY position").all() as any[];
		assert.deepEqual(rows.map((r) => [r.video_id, r.position]), [['v022', 1], ['v021', 2]]);
	});

	it('a pin in a home row that is switched off: the video still shows where an enabled row ranks it', async () => {
		const { search, env } = await library(40);
		search.db.exec("INSERT INTO discovery_home_rails (rail, position, enabled, updated_at) VALUES ('featured', 1, 1, 0), ('new', 2, 1, 0), ('trending', 3, 0, 0), ('popular', 4, 0, 0), ('categories', 5, 0, 0)");
		await runDiscoveryRank(env, NOW - 60_000);
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const home = async () => ((await (await app.request('/api/discovery/home?limit=12&language=en', {}, env)).json()) as any).data.rails as any[];
		resetHomeCacheForTests();
		const ranked = (await home()).find((r) => r.key === 'featured').data[2].id as string;
		search.db
			.prepare('INSERT INTO discovery_pins (id, rail, kind, target_id, position, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
			.run('p-off', 'popular', 'video', ranked, 1, 'admin', NOW, 'admin', NOW);
		await runDiscoveryRank(env, NOW);
		resetHomeCacheForTests();
		const rows = await home();
		assert.ok(!rows.some((r) => r.key === 'popular'), 'Popular is off');
		assert.ok(rows.find((r) => r.key === 'featured').data.some((v: any) => v.id === ranked), 'the video stays in the enabled row');
	});

	it('the run summary lists at most MAX_PIN_SKIPS skipped pins', () => {
		const built = Array.from({ length: MAX_PIN_SKIPS + 50 }, (_, i) => ({
			rail: 'new' as const,
			scope: '',
			result: { mode: 'new', label: 'latest', signalItems: 0, items: [], skippedPins: [{ id: `p${i}`, kind: 'video' as const, targetId: `x${i}`, position: 1, reason: 'not_published' as const }] } as any,
		}));
		assert.equal(summarizePinSkips(built).length, MAX_PIN_SKIPS);
	});

	it('keepPinnedSlots holds only pins within the row; one past the end keeps its place in order', () => {
		const e = (id: string, position: number, reason = 'fresh') => ({ id, position, reason });
		// Slot 1 left out as a repeat: 2..12 move up, the pin at 13 comes right after them (then the cursor is 13)
		const entries = [...Array.from({ length: 11 }, (_, i) => e(`n${i + 2}`, i + 2)), e('PIN13', 13, 'pinned'), e('n14', 14)];
		assert.deepEqual(keepPinnedSlots(entries, 12).map((x) => x.id), [...Array.from({ length: 11 }, (_, i) => `n${i + 2}`), 'PIN13']);
		// Two pins on slot 12 (the second moved to 13 by the ranking): 12 is held, 13 follows in order on the next page
		const two = [...Array.from({ length: 11 }, (_, i) => e(`n${i + 1}`, i + 1)), e('PIN12', 12, 'pinned'), e('PIN12b', 13, 'pinned'), e('n14', 14)];
		const row = keepPinnedSlots(two, 12);
		assert.deepEqual(row.map((x) => x.id), [...Array.from({ length: 11 }, (_, i) => `n${i + 1}`), 'PIN12']);
		assert.equal(Math.max(...row.map((x) => x.position)), 12, 'the cursor stops at 12: PIN12b opens the next page');
	});

	it('dedupeHome settles when two states take turns (odd or even number of rails)', () => {
		const entry = (id: string, reason = 'fresh', position = 1) => ({ video: { id } as any, position, reason, score: 1 });
		const meta = (label: string) => ({ rail: 'new' as const, scope: '', mode: 'new' as const, label: label as any, items: 6, signalItems: 0, computedAt: '' });
		const featured = { key: 'featured' as const, rail: 'featured' as const, page: { meta: meta('featured'), entries: ['x', 'y1', 'y2', 'y3'].map((id) => entry(id)) } };
		const popular = { key: 'popular' as const, rail: 'popular' as const, page: { meta: meta('popular'), entries: ['y1', 'y2', 'y3', 'b1', 'b2', 'b3'].map((id) => entry(id)) } };
		const fresh = { key: 'new' as const, rail: 'new' as const, page: { meta: meta('new_this_week'), entries: [entry('x', 'pinned', 1), ...['b1', 'b2', 'b3', 'z'].map((id, i) => entry(id, 'fresh', i + 2))] } };
		const out = dedupeHome([featured, popular, fresh] as any[], 12);
		assert.deepEqual(out.map((r) => [r.key, r.videos.map((e: any) => e.video.id)]), [['featured', ['x', 'y1', 'y2', 'y3']], ['new', ['b1', 'b2', 'b3', 'z']]]);
		// One more rail (an even count) gives the same answer
		const extra = { key: 'trending' as const, rail: 'trending:week' as const, page: { meta: meta('trending_this_week'), entries: ['t1', 't2', 't3', 't4'].map((id) => entry(id)) } };
		const four = dedupeHome([featured, popular, fresh, extra] as any[], 12);
		assert.deepEqual(four.map((r) => [r.key, r.videos.map((e: any) => e.video.id)]), [['featured', ['x', 'y1', 'y2', 'y3']], ['new', ['b1', 'b2', 'b3', 'z']], ['trending', ['t1', 't2', 't3', 't4']]]);
	});

	it('dedupeHome drops a rail that would show fewer than the minimum', () => {
		const entry = (id: string) => ({ video: { id } as any, position: 1, reason: 'prior' as const, score: 1 });
		const meta = (label: string) => ({ rail: 'new' as const, scope: '', mode: 'new' as const, label: label as any, items: 5, signalItems: 0, computedAt: '' });
		const out = dedupeHome(
			[
				{ key: 'featured', rail: 'featured', page: { meta: meta('featured'), entries: ['a', 'b', 'c', 'd', 'e'].map(entry) } },
				{ key: 'new', rail: 'new', page: { meta: meta('new_this_week'), entries: ['a', 'b', 'c', 'f', 'g'].map(entry) } },
			],
			12,
		);
		assert.deepEqual(out.map((r) => r.key), ['featured']);
	});

	it('serves freshly precomputed home rails with one indexed query and zero videos-bucket operations per L1 miss', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { search, env, videos } = await library(140);
		for (const v of videos) await syncOwnership(search as never, 'video', v.id, v, Date.now(), 1);
		env.global_settings = new MemoryBucket();
		await readyWriters(env.global_settings);
		await runDiscoveryRank(env, Date.now());
		assert.ok(env.global_settings.store.has(HOME_SNAPSHOT_KEY));
		resetHomeCacheForTests(); // Exercise the serialized snapshot as another isolate would.
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const reads: string[] = [];
		const get = env.videos.get.bind(env.videos);
		env.videos.get = (key: string) => { reads.push(key); return get(key); };
		await viewerCategoriesOn(env); // The feature switches: one read per isolate per 30 s, shared by every route
		for (const language of ['en', 'ar']) {
			search.trace = [];
			const before = env.videos.calls;
			const res = await app.request(`/api/discovery/home?limit=24&language=${language}`, {}, env);
			assert.equal(res.status, 200);
			const { data } = await res.json() as any;
			assert.ok(data.rails.length >= 2);
			assert.ok(data.rails.every((rail: any) => rail.data.length >= MIN_HOME_ITEMS));
			assert.deepEqual(reads, []);
			assert.equal(env.videos.calls - before, 0);
			assert.equal(search.trace.length, 1);
			const [query] = search.trace;
			assert.equal(query.params.length, 1);
			const plan = search.plan(query).join('\n');
			for (const alias of ['v', 'o', 'r']) assert.match(plan, new RegExp(`SEARCH ${alias} USING`));
		}
	});

	it('serves 96 cards spread across 12,000 UUID keys with one D1 bind and no videos-bucket operations', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		// Candidate keys interleave with 99 other records each, across the entire UUID range.
		const uuid = (i: number) => Math.floor(i * 0x100000000 / 12000).toString(16).padStart(8, '0') + '-0000-4000-8000-000000000000';
		const { env, search, request } = await categorySnapshot(i => ({ id: uuid(i) }), 100);
		assert.equal(env.videos.store.size, 12000);
		assert.equal(search.count('search_videos'), 12000);
		await viewerCategoriesOn(env); // The feature switches: one read per isolate per 30 s
		search.trace = [];
		const lists: string[] = [];
		const list = env.global_settings.list.bind(env.global_settings);
		env.global_settings.list = (options: { prefix: string }) => { lists.push(options.prefix); return list(options); };
		const before = env.videos.calls;
		assert.equal((await request()).length, 96);
		assert.equal(search.trace.length, 1);
		assert.equal(search.trace[0].params.length, 1);
		assert.equal(JSON.parse(String(search.trace[0].params[0])).length, 120);
		assert.deepEqual(lists, ['discovery/visibility/v1/']);
		assert.equal(env.videos.calls - before, 0, 'no video GET, HEAD or LIST');
	});

	it('rejects indexed withdrawals and rechecks missing, uncertain and changed records against R2', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { env, search, request } = await categorySnapshot();
		search.db.exec(`
			UPDATE search_videos SET visible = 0 WHERE id = 'v000';
			UPDATE content_ownership SET is_public = 0 WHERE kind = 'video' AND id = 'v001';
			UPDATE content_ownership SET is_hidden = 1 WHERE kind = 'video' AND id = 'v002';
			UPDATE content_ownership SET is_deleted = 1 WHERE kind = 'video' AND id = 'v003';
			UPDATE content_ownership SET upload_status = 'processing' WHERE kind = 'video' AND id = 'v004';
			UPDATE content_ownership SET studio_status = 'in_review' WHERE kind = 'video' AND id = 'v005';
			UPDATE content_ownership SET schedule_status = 'publishing' WHERE kind = 'video' AND id = 'v006';
			DELETE FROM search_videos WHERE id = 'v007';
			DELETE FROM content_ownership WHERE kind = 'video' AND id = 'v008';
			UPDATE content_ownership SET source_version = 2 WHERE kind = 'video' AND id = 'v009';
			INSERT INTO index_repairs (entity, id, r2_key, reason, created_at, updated_at)
				VALUES ('video', 'v010', 'v010', 'reread', 1, 1);
		`);
		// The queue can lag even when both D1 projections agree and neither has a recorded failure.
		for (const [id, change] of Object.entries({
			v011: { review: { status: 'checking' } }, v012: { premiereHold: { streamId: 'stream' } },
			v013: { markedForDeletion: true }, v014: { isPublic: false, isUnlisted: true }, v015: { isDraft: true },
		})) await env.videos.put(id, JSON.stringify({ ...env.videos.read(id), ...change }));
		await env.videos.delete('v016');
		const reads: string[] = [];
		const get = env.videos.get.bind(env.videos);
		env.videos.get = (id: string) => { reads.push(id); return get(id); };
		const ids = await request();
		assert.equal(ids.length, 83);
		assert.deepEqual(ids.slice(0, 5), ['v007', 'v008', 'v009', 'v010', 'v017']);
		for (let i = 7; i <= 16; i++) assert.ok(reads.includes(video(i).id));
		assert.ok(reads.length < 24, 'only changed shards and uncertain D1 rows need revalidation');
	});

	it('falls back when visibility markers cannot be read and fails closed without the videos binding', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { env, request } = await categorySnapshot();
		env.global_settings.list = async () => { throw new Error('markers unavailable'); };
		await env.videos.put('v094', JSON.stringify(video(94, { markedForDeletion: true })));
		const calls = env.videos.calls;
		const ids = await request();
		assert.equal(ids.length, 95);
		assert.ok(!ids.includes('v094'));
		assert.equal(env.videos.calls - calls, 96);
		env.videos = undefined;
		assert.deepEqual(await request('ar'), []);
	});

	it('checks canonical R2 during a mixed rollout, the drain, and after a rollback to a legacy writer', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { env, rawVideos, request } = await categorySnapshot();
		const settings: MemoryBucket = env.global_settings;
		const admin = visibilityPrefix + 'ready/admin-api';
		await settings.delete(admin);
		// A legacy edge card and the matching legacy snapshot both say public.
		const oldCard = { video: rawVideos.read('v000'), etag: rawVideos.etag('v000'), epoch: '' };
		const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
		Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
			match: async (url: string) => url.endsWith('/discovery-home-video/v3/v000') ? Response.json(oldCard) : undefined,
			put: async () => {},
		} } });
		t.after(() => { if (previous) Object.defineProperty(globalThis, 'caches', previous); else Reflect.deleteProperty(globalThis, 'caches'); });
		// Reproduce a pre-rollout snapshot with uninitialized epochs, and an old admin write without the barrier.
		const snapshot = settings.read(HOME_SNAPSHOT_KEY);
		for (const id of Object.keys(snapshot.visibilityEpochs)) snapshot.visibilityEpochs[id] = '';
		await settings.put(HOME_SNAPSHOT_KEY, JSON.stringify(snapshot));
		await rawVideos.put('v000', JSON.stringify(video(0, { isPublic: false })));
		const checkFallback = async () => {
			resetHomeCacheForTests();
			const before = rawVideos.calls;
			assert.ok(!(await request()).includes('v000'));
			assert.equal(rawVideos.calls - before, 97, 'one stale edge ETag check and 96 canonical GETs');
		};
		await checkFallback();
		await recordDiscoveryWriter(settings, 'admin-api');
		await checkFallback();
		settings.uploaded.set(admin, new Date(Date.now() - 120_001));
		await checkFallback(); // A proof from before activation never becomes valid.
		const epoch = await discoveryVisibilityEpochs(settings);
		assert.ok(epoch('v000'));
		// Selecting another writer version withdraws trust immediately, even with a previous ready record.
		await settings.put(visibilityPrefix + 'target/admin-api', JSON.stringify({ version: 'next' }));
		await recordDiscoveryWriter(settings, 'admin-api', 'old');
		assert.equal((await discoveryVisibilityEpochs(settings))('v000'), null);
		await recordDiscoveryWriter(settings, 'admin-api', 'next');
		assert.equal((await discoveryVisibilityEpochs(settings))('v000'), null);
		settings.uploaded.set(admin, new Date(Date.now() - 120_001));
		assert.notEqual((await discoveryVisibilityEpochs(settings))('v000'), epoch('v000'));
	});

	for (const failed of ['epoch put', 'pending delete']) {
		it(`keeps a committed withdrawal and syncs D1 after a failed ${failed}`, async (t) => {
			resetHomeCacheForTests();
			t.after(resetHomeCacheForTests);
			const { env, search, request, rawVideos } = await categorySnapshot();
			const settings: MemoryBucket = env.global_settings;
			if (failed === 'epoch put') {
				const put = settings.put.bind(settings);
				t.mock.method(settings, 'put', (...args: Parameters<typeof put>) => {
					if (args[0].startsWith(visibilityPrefix + 'epoch/')) throw new Error('epoch write unavailable');
					return put(...args);
				});
			} else {
				t.mock.method(settings, 'delete', () => { throw new Error('intent cleanup unavailable'); });
			}
			const work: Promise<unknown>[] = [];
			const synced = withSearchSync(env, { waitUntil: (p: Promise<unknown>) => work.push(p) });
			const committed = await synced.videos.put('v001', JSON.stringify(video(1, { isPublic: false })));
			assert.ok(committed.etag);
			await Promise.all(work);
			assert.equal(search.db.prepare("SELECT is_public FROM content_ownership WHERE id = 'v001'").get()?.is_public, 0);
			assert.equal(search.db.prepare("SELECT id FROM search_videos WHERE id = 'v001'").get(), undefined);
			// An admin withdrawal whose D1 indexing is still queued must also be hidden.
			await env.videos.put('v000', JSON.stringify(video(0, { isPublic: false })));
			assert.equal((await discoveryVisibilityEpochs(settings))('v000'), null);
			assert.equal([...settings.store.keys()].filter(key => key.startsWith(visibilityPrefix + 'pending/')).length, 2);
			const reads = t.mock.method(rawVideos, 'get');
			const ids = await request();
			assert.ok(!ids.includes('v000') && !ids.includes('v001'));
			assert.ok(reads.mock.calls.some(call => call.arguments[0] === 'v000'));
		});
	}

	it('reconciles multiple pages of abandoned intents and preserves fresh withdrawals', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { env, rawVideos, request } = await categorySnapshot();
		const settings: MemoryBucket = env.global_settings;
		const before = await discoveryVisibilityEpochs(settings);
		const now = Date.now();
		const pending = visibilityPrefix + 'pending/';
		for (let i = 0; i < 1002; i++) {
			const key = pending + '4-5/' + i;
			await settings.put(key, '');
			settings.uploaded.set(key, new Date(now - 300_001));
		}
		const fresh = pending + '6/in-flight';
		await settings.put(fresh, '');
		assert.equal((await discoveryVisibilityEpochs(settings))('v001'), null, 'truncated marker page');
		const list = t.mock.method(settings, 'list');
		await reconcileDiscoveryVisibility(settings, now);
		const pages = list.mock.calls.filter(call => call.arguments[0]?.prefix === pending);
		assert.equal(pages.length, 2);
		assert.ok(pages[1].arguments[0]?.cursor);
		assert.deepEqual([...settings.store.keys()].filter(key => key.startsWith(pending)), [fresh]);
		const after = await discoveryVisibilityEpochs(settings);
		// The one-character keys hash to their ASCII codes modulo 256.
		for (const slot of [4, 5]) {
			const id = String.fromCharCode(256 + slot);
			assert.ok(after(id));
			assert.notEqual(after(id), before(id));
		}
		assert.equal(after(String.fromCharCode(262)), null);
		const calls = rawVideos.calls;
		assert.equal((await request()).length, 96);
		assert.equal(rawVideos.calls - calls, 0, 'unaffected cards recover their original read budget');
	});

	it('keeps overlapping withdrawals pending until each write has settled', async () => {
		const settings = new MemoryBucket();
		await readyWriters(settings);
		const releases: Array<() => void> = [];
		const started = Promise.withResolvers<void>();
		const bucket = withDiscoveryVisibilityWrites({ global_settings: settings, videos: {
			put: (_id: string, _body: string) => new Promise<void>(resolve => {
				releases.push(resolve);
				if (releases.length === 2) started.resolve();
			}),
		} }).videos;
		const writes = [bucket.put('v', '{"isHidden":true}'), bucket.put('v', '{"review":{"status":"checking"}}')];
		await started.promise;
		const epoch = async () => (await discoveryVisibilityEpochs(settings))('v');
		assert.equal(await epoch(), null);
		releases[0]();
		await writes[0];
		assert.equal(await epoch(), null);
		releases[1]();
		await writes[1];
		assert.ok(await epoch());
	});

	it('limits concurrent fallback GETs to 16, caches negatives and retries transient failures during backoff', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { env, search, request } = await categorySnapshot();
		const cache = new Map<string, Response>();
		const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
		Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
			match: async (key: string) => cache.get(key)?.clone(),
			put: async (key: string, response: Response) => { cache.set(key, response); },
		} } });
		t.after(() => { if (previous) Object.defineProperty(globalThis, 'caches', previous); else Reflect.deleteProperty(globalThis, 'caches'); });
		let attempts = 0;
		search.batch = async () => { attempts++; throw new Error('D1 overloaded'); };
		const hidden = [
			{ isPublic: false }, { isHidden: true }, { isDeleted: true }, { markedForDeletion: true },
			{ uploadStatus: 'processing' }, { review: { status: 'rejected' } }, { isDraft: true },
			{ scheduledPublishStatus: 'scheduled' }, { premiereHold: { streamId: 'stream' } }, { isPublic: false, isUnlisted: true },
		];
		for (const [i, fields] of hidden.entries()) {
			const v = video(i, fields);
			await env.videos.put(v.id, JSON.stringify(v));
		}
		await env.videos.delete('v010');
		let active = 0;
		let peak = 0;
		let fail = true;
		const reads: string[] = [];
		const get = env.videos.get.bind(env.videos);
		env.videos.get = async (id: string) => {
			reads.push(id);
			peak = Math.max(peak, ++active);
			try {
				await new Promise(resolve => setTimeout(resolve, 1));
				if (id === 'v011' && fail) throw new Error('Injected read failure');
				return await get(id);
			} finally { active--; }
		};
		assert.deepEqual(await request(), Array.from({ length: 84 }, (_, i) => video(i + 12).id));
		assert.equal(reads.length, 96);
		assert.equal(peak, 16);
		assert.equal(attempts, 1);
		assert.ok(VIDEO_TTL >= HOME_TTL);
		assert.equal([...cache.entries()].find(([key]) => key.endsWith('/v000'))?.[1].headers.get('Cache-Control'), `public, max-age=${VIDEO_TTL}`);
		// A cached positive changed after the first request. Ignore its stale ETag, even in backoff.
		await env.videos.put('v012', JSON.stringify(video(12, { isPublic: false })));
		fail = false;
		reads.length = 0;
		const second = await request('ar');
		assert.deepEqual(second, ['v011', ...Array.from({ length: 83 }, (_, i) => video(i + 13).id)]);
		assert.deepEqual(reads.sort(), ['v011', 'v012']);
		assert.equal(attempts, 1);
	});

	it('filters newly private videos even while D1 backoff blocks rebuild, and caps stale snapshot age', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { search, env } = await library(40);
		env.global_settings = new MemoryBucket();
		await runDiscoveryRank(env, Date.now());

		const cache = new Map<string, Response>();
		const previousCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
		Object.defineProperty(globalThis, 'caches', {
			configurable: true,
			value: {
				default: {
					match: async (key: string) => cache.get(key)?.clone(),
					put: async (key: string, value: Response) => {
						cache.set(key, value);
					},
				},
			},
		});
		t.after(() => {
			if (previousCaches) Object.defineProperty(globalThis, 'caches', previousCaches);
			else Reflect.deleteProperty(globalThis, 'caches');
		});

		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const initial = (await (await app.request('/api/discovery/home?limit=4&language=en', {}, env)).json()) as any;
		const firstRail = initial.data.rails[0];
		const hiddenId = firstRail.data[0].id as string;

		// Make the snapshot stale (> HOME_SNAPSHOT_TTL_MS) so SWR tries D1 and hits overload backoff,
		// AND make hiddenId private, AND expire the per-colo response and video caches
		const snap = JSON.parse(env.global_settings.store.get(HOME_SNAPSHOT_KEY)!);
		snap.generatedAt = Date.now() - HOME_SNAPSHOT_TTL_MS - 10_000;
		env.global_settings.store.set(HOME_SNAPSHOT_KEY, JSON.stringify(snap));
		resetHomeCacheForTests();
		cache.clear();
		const storedVideo = JSON.parse(env.videos.store.get(hiddenId));
		env.videos.store.set(hiddenId, JSON.stringify({ ...storedVideo, isPublic: false }));
		const origBatch = search.batch?.bind(search);
		search.batch = (async () => {
			throw new Error('D1_ERROR: D1 DB is overloaded.');
		}) as any;

		const refreshed = (await (await app.request('/api/discovery/home?limit=4&language=en', {}, env)).json()) as any;
		assert.ok(refreshed.data.rails.length > 0);
		assert.ok(refreshed.data.rails.every((r: any) => r.data.every((v: any) => v.id !== hiddenId)));

		// If every item of a rail becomes private (leaving < MIN_HOME_ITEMS), the rail is dropped
		const secondRail = initial.data.rails[1];
		const secondSnapRail = snap.rails.find((r: any) => r.key === secondRail.key && r.category === secondRail.category);
		for (const entry of secondSnapRail.entries.slice(1)) {
			const v = JSON.parse(env.videos.store.get(entry.video.id));
			env.videos.store.set(entry.video.id, JSON.stringify({ ...v, isPublic: false }));
		}
		cache.clear();
		const afterDrop = (await (await app.request('/api/discovery/home?limit=4&language=en', {}, env)).json()) as any;
		assert.ok(!afterDrop.data.rails.some((r: any) => r.key === secondRail.key && r.category === secondRail.category));

		// Hard age cap: snapshot older than HOME_SNAPSHOT_MAX_AGE_MS is not served from L2 when D1 is healthy; it rebuilds from D1
		resetHomeCacheForTests();
		cache.clear();
		search.batch = origBatch;
		snap.generatedAt = Date.now() - HOME_SNAPSHOT_MAX_AGE_MS - 10_000;
		snap.rails[0].entries = snap.rails[0].entries.map((e: any) => ({ ...e, video: { ...e.video, title: 'STALE_SHOULD_NOT_SERVE' } }));
		env.global_settings.store.set(HOME_SNAPSHOT_KEY, JSON.stringify(snap));
		const rebuiltRes = await app.request('/api/discovery/home?limit=4&language=en', {}, env);
		assert.equal(rebuiltRes.status, 200);
		const rebuiltBody = (await rebuiltRes.json()) as any;
		assert.ok(rebuiltBody.data.rails.length > 0);
		assert.ok(rebuiltBody.data.rails[0].data.every((v: any) => v.title !== 'STALE_SHOULD_NOT_SERVE'));
	});

	it('revalidates snapshot > HOME_SNAPSHOT_MAX_AGE_MS via R2 during D1 overload/backoff instead of serving unrevalidated edge stale body', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { search, env } = await library(40);
		env.global_settings = new MemoryBucket();
		await runDiscoveryRank(env, Date.now());

		const cache = new Map<string, Response>();
		const previousCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
		Object.defineProperty(globalThis, 'caches', {
			configurable: true,
			value: {
				default: {
					match: async (key: string) => cache.get(key)?.clone(),
					put: async (key: string, value: Response) => {
						cache.set(key, value);
					},
				},
			},
		});
		t.after(() => {
			if (previousCaches) Object.defineProperty(globalThis, 'caches', previousCaches);
			else Reflect.deleteProperty(globalThis, 'caches');
		});

		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const seedRes = await app.request('/api/discovery/home?limit=4&language=en', {}, env);
		const seedBody = (await seedRes.json()) as any;
		const hiddenId = seedBody.data.rails[0].data[0].id as string;

		// Snapshot is 46 min old (> HOME_SNAPSHOT_MAX_AGE_MS), discovery-home-stale still contains hiddenId,
		// hiddenId is now private in R2, L1 + per-video edge cache expired, and D1 is overloaded
		const snap = JSON.parse(env.global_settings.store.get(HOME_SNAPSHOT_KEY)!);
		snap.generatedAt = Date.now() - HOME_SNAPSHOT_MAX_AGE_MS - 60_000;
		env.global_settings.store.set(HOME_SNAPSHOT_KEY, JSON.stringify(snap));
		resetHomeCacheForTests();
		for (const key of [...cache.keys()]) {
			if (key.includes('/discovery-home/') || key.includes('/discovery-home-video/')) cache.delete(key);
		}
		assert.ok([...cache.keys()].some((k) => k.includes('/discovery-home-stale/')), 'expected stale edge body to exist');

		const stored = JSON.parse(env.videos.store.get(hiddenId));
		env.videos.store.set(hiddenId, JSON.stringify({ ...stored, isPublic: false }));
		let d1Attempts = 0;
		const origBatch = search.batch?.bind(search);
		search.batch = (async () => {
			d1Attempts++;
			throw new Error('D1_ERROR: D1 DB is overloaded.');
		}) as any;

		// 1) Over-cap D1 rebuild fails -> revalidates existing snapshot via R2, drops private video, returns no-store
		const first = await app.request('/api/discovery/home?limit=4&language=en', {}, env);
		assert.equal(first.status, 200);
		assert.equal(first.headers.get('Cache-Control'), 'no-store');
		assert.equal(d1Attempts, 1);
		const firstBody = (await first.json()) as any;
		assert.ok(firstBody.data.rails.length > 0);
		assert.ok(firstBody.data.rails.every((r: any) => r.data.every((v: any) => v.id !== hiddenId)));

		// 2) Subsequent request during D1 backoff STILL skips D1 and serves revalidated snapshot (not discovery-home-stale)
		const second = await app.request('/api/discovery/home?limit=4&language=en', {}, env);
		assert.equal(second.status, 200);
		assert.equal(second.headers.get('Cache-Control'), 'no-store');
		assert.equal(d1Attempts, 1);
		const secondBody = (await second.json()) as any;
		assert.ok(secondBody.data.rails.length > 0);
		assert.ok(secondBody.data.rails.every((r: any) => r.data.every((v: any) => v.id !== hiddenId)));

		// Unmigrated tables (with working search.batch, not overloaded) return no-store on empty body
		resetHomeCacheForTests();
		cache.clear();
		search.batch = origBatch;
		search.db.exec('DROP TABLE discovery_rails');
		const unmigrated = await app.request('/api/discovery/home?limit=4&language=en', {}, { ...env, global_settings: new MemoryBucket() });
		assert.equal(unmigrated.status, 200);
		assert.equal(unmigrated.headers.get('Cache-Control'), 'no-store');
		assert.deepEqual(((await unmigrated.json()) as any).data.rails, []);
	});

	it('revalidates stale edge body when snapshot is unreadable during D1 overload/backoff, drops private items, and returns remaining TTL', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { search, env } = await library(40);
		env.global_settings = new MemoryBucket();
		await runDiscoveryRank(env, Date.now());

		const cache = new Map<string, Response>();
		const previousCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
		Object.defineProperty(globalThis, 'caches', {
			configurable: true,
			value: {
				default: {
					match: async (key: string) => cache.get(key)?.clone(),
					put: async (key: string, value: Response) => {
						cache.set(key, value);
					},
				},
			},
		});
		t.after(() => {
			if (previousCaches) Object.defineProperty(globalThis, 'caches', previousCaches);
			else Reflect.deleteProperty(globalThis, 'caches');
		});

		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const seedRes = await app.request('/api/discovery/home?limit=4&language=en', {}, env);
		const seedBody = (await seedRes.json()) as any;
		const hiddenId = seedBody.data.rails[0].data[0].id as string;

		// 1) When stale edge body is still 100% public & snapshot unreadable (e.g. R2 throw) during D1 overload:
		// stale is revalidated cleanly -> public max-age=30, and L1 hit returns remaining TTL (<= 30)
		resetHomeCacheForTests();
		for (const key of [...cache.keys()]) {
			if (key.includes('/discovery-home/') || key.includes('/discovery-home-video/')) cache.delete(key);
		}
		search.batch = (async () => {
			throw new Error('D1_ERROR: D1 DB is overloaded.');
		}) as any;
		const failingSettings = {
			get: async () => {
				throw new Error('R2 read failed');
			},
		};
		const cold1 = await app.request('/api/discovery/home?limit=4&language=en', {}, { ...env, global_settings: failingSettings as never });
		assert.equal(cold1.status, 200);
		assert.equal(cold1.headers.get('Cache-Control'), 'public, max-age=30');
		const cold2 = await app.request('/api/discovery/home?limit=4&language=en', {}, { ...env, global_settings: failingSettings as never });
		assert.equal(cold2.status, 200);
		assert.match(cold2.headers.get('Cache-Control') ?? '', /^public, max-age=(?:[12]?\d|30)$/);

		// 2) Now make hiddenId private, expire L1 + video cache, corrupt snapshot (unreadable v !== 1):
		// respondD1Failure revalidates the stale edge body, drops hiddenId, and returns no-store (never caching the partial stale)
		resetHomeCacheForTests();
		for (const key of [...cache.keys()]) {
			if (key.includes('/discovery-home/') || key.includes('/discovery-home-video/')) cache.delete(key);
		}
		const stored = JSON.parse(env.videos.store.get(hiddenId));
		env.videos.store.set(hiddenId, JSON.stringify({ ...stored, isPublic: false }));
		env.global_settings.store.set(HOME_SNAPSHOT_KEY, JSON.stringify({ v: 999, generatedAt: Date.now(), order: [], rails: [] }));

		const backoffRes = await app.request('/api/discovery/home?limit=4&language=en', {}, env);
		assert.equal(backoffRes.status, 200);
		assert.equal(backoffRes.headers.get('Cache-Control'), 'no-store');
		const backoffBody = (await backoffRes.json()) as any;
		assert.ok(backoffBody.data.rails.length > 0);
		assert.ok(backoffBody.data.rails.every((r: any) => r.data.every((v: any) => v.id !== hiddenId)));
	});

	it('revalidates fallback category rails before displaying them when an earlier category drops', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { env } = await library(60);
		env.global_settings = new MemoryBucket();

		// Build a fresh snapshot with 6 distinct category rails (A..F), each with 5 non-overlapping videos
		const cats = ['catA', 'catB', 'catC', 'catD', 'catE', 'catF'];
		const snapRails = cats.map((cat, idx) => ({
			key: 'categories' as const,
			rail: 'top' as const,
			scope: `cat:${cat}`,
			category: cat,
			categoryLabel: { en: cat, ar: `${cat}-ar` },
			meta: { rail: 'top' as const, scope: `cat:${cat}`, mode: 'top' as const, label: 'top' as const, items: 5, signalItems: 0, computedAt: new Date().toISOString() },
			entries: Array.from({ length: 5 }, (_, j) => {
				const vId = `v${String(idx * 5 + j).padStart(3, '0')}`;
				const v = JSON.parse(env.videos.store.get(vId));
				return { video: v, position: j + 1, reason: 'prior' as const, score: 10 - j };
			}),
		}));
		env.global_settings.store.set(
			HOME_SNAPSHOT_KEY,
			JSON.stringify({ v: 1, generatedAt: Date.now(), order: ['categories'], rails: snapRails }),
		);

		// Make all of catC private so catE slides into the 4th displayed slot, AND make 1 item of catE private
		for (let j = 0; j < 5; j++) {
			const id = `v${String(2 * 5 + j).padStart(3, '0')}`;
			env.videos.store.set(id, JSON.stringify({ ...JSON.parse(env.videos.store.get(id)), isPublic: false }));
		}
		const privateInE = 'v020';
		env.videos.store.set(privateInE, JSON.stringify({ ...JSON.parse(env.videos.store.get(privateInE)), isPublic: false }));

		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const res = await app.request('/api/discovery/home?limit=4&language=en', {}, env);
		assert.equal(res.status, 200);
		assert.match(res.headers.get('Cache-Control') ?? '', /^public, max-age=30$/);
		const body = (await res.json()) as any;
		assert.deepEqual(body.data.rails.map((r: any) => r.category), ['catA', 'catB', 'catD', 'catE']);
		const railE = body.data.rails.find((r: any) => r.category === 'catE');
		assert.equal(railE.data.length, 4);
		assert.ok(railE.data.every((v: any) => v.id !== privateInE));
	});

	it('sets rail cursor to last displayed position instead of snapshot fetch limit', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { env } = await library(60);
		env.global_settings = new MemoryBucket();
		await runDiscoveryRank(env, Date.now());
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const res = await app.request('/api/discovery/home?limit=4&language=en', {}, env);
		assert.equal(res.status, 200);
		const body = (await res.json()) as any;
		assert.ok(body.data.rails.length >= 2);
		assert.equal(body.data.rails[0].data.length, 4);
		assert.equal(body.data.rails[0].cursor, 'p:4');
		assert.ok(!body.data.rails.some((r: any) => r.cursor === `p:${MAX_HOME_LIMIT + 8}`));
	});

	it('persists home snapshot even when individual video R2 reads fail', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { env } = await library(40);
		env.global_settings = new MemoryBucket();
		const origGet = env.videos.get.bind(env.videos);
		const brokenId = 'v039';
		env.videos.get = async (id: string) => {
			if (id === brokenId) throw new Error('Network connection lost.');
			return origGet(id);
		};

		// 1) Cron snapshot writer drops the unreadable item and still writes the snapshot
		await runDiscoveryRank(env, Date.now());
		assert.ok(env.global_settings.store.has(HOME_SNAPSHOT_KEY), 'expected job to persist snapshot despite 1 R2 read failure');
		const savedByJob = JSON.parse(env.global_settings.store.get(HOME_SNAPSHOT_KEY)!);
		assert.ok(savedByJob.rails.every((r: any) => r.entries.every((e: any) => e.video.id !== brokenId)));

		// 2) On-demand SWR/cold builder also persists the snapshot even if an R2 read throws
		env.global_settings.store.delete(HOME_SNAPSHOT_KEY);
		resetHomeCacheForTests();
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const res = await app.request('/api/discovery/home?limit=4&language=en', {}, env);
		assert.equal(res.status, 200);
		const body = (await res.json()) as any;
		assert.ok(body.data.rails.length > 0);
		assert.ok(env.global_settings.store.has(HOME_SNAPSHOT_KEY), 'expected cold builder to persist snapshot despite 1 R2 read failure');
	});

	it('serves partial rails on cold D1 partial failure without caching blank home', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { search, env } = await library(60);
		await runDiscoveryRank(env, NOW);

		// Simulate a non-batch D1 store where only trending:week fails with overload while other rails succeed
		const basePrepare = search.prepare.bind(search);
		const partialDb = {
			prepare: (sql: string) => {
				const stmt = basePrepare(sql);
				return {
					bind: (...vals: unknown[]) => {
						const bound = stmt.bind(...vals);
						return {
							all: async () => {
								if (sql.includes('discovery_rail_items') && vals[0] === 'trending:week') {
									throw new Error('D1_ERROR: D1 DB is overloaded.');
								}
								return bound.all();
							},
							first: () => bound.first(),
						};
					},
					all: () => stmt.all(),
					first: () => stmt.first(),
				};
			},
		};
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const res = await app.request('/api/discovery/home?limit=4&language=en', {}, { ...env, SEARCH_DB: partialDb });
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('Cache-Control'), 'no-store');
		const body = (await res.json()) as any;
		assert.ok(body.data.rails.length >= 1, 'expected successful rails to be served instead of blank');
		assert.ok(!body.data.rails.some((r: any) => r.rail === 'trending:week'));
	});

	it('keeps lang:ar and lang:en rails separated in the snapshot and home response', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { env } = await library(40, (i) =>
			i % 2 === 0
				? { language: 'ar', title: `درس ${i}`, titleLocalized: { ar: `درس ${i}`, en: `Lesson AR ${i}` } }
				: { language: 'en', title: `English Talk ${i}`, titleLocalized: { en: `English Talk ${i}`, ar: `محاضرة ${i}` } },
		);
		env.global_settings = new MemoryBucket();
		await runDiscoveryRank(env, Date.now());
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const arBody = (await (await app.request('/api/discovery/home?limit=4&language=ar', {}, env)).json()) as any;
		const enBody = (await (await app.request('/api/discovery/home?limit=4&language=en', {}, env)).json()) as any;
		const arIds = arBody.data.rails[0].data.map((v: any) => v.id);
		const enIds = enBody.data.rails[0].data.map((v: any) => v.id);
		assert.notDeepEqual(arIds, enIds);
		assert.ok(arIds.every((id: string) => Number(id.slice(1)) % 2 === 0), `expected ar rail to rank ar videos first: ${arIds}`);
		assert.ok(enIds.every((id: string) => Number(id.slice(1)) % 2 === 1), `expected en rail to rank en videos first: ${enIds}`);
	});

	it('discovery_rails home metadata query uses primary key without table scan', () => {
		const search = new SqliteD1();
		const plan = search.db
			.prepare(
				"EXPLAIN QUERY PLAN SELECT rail, scope, mode, label, items, signal_items, computed_at FROM discovery_rails WHERE (rail IN ('featured', 'trending:week', 'new', 'popular') AND scope IN ('', 'lang:ar', 'lang:en')) OR (rail = 'top' AND scope >= 'cat:' AND scope < 'cat;')",
			)
			.all() as Array<{ detail: string }>;
		assert.ok(plan.some((p) => p.detail.includes('SEARCH discovery_rails USING PRIMARY KEY')), JSON.stringify(plan));
		assert.ok(!plan.some((p) => /\bSCAN discovery_rails\b/.test(p.detail)), JSON.stringify(plan));
	});

	it('serves stale snapshot on D1 overload and backs off so D1 failures never repeat per request', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { search, env } = await library(80);
		env.global_settings = new MemoryBucket();
		await runDiscoveryRank(env, Date.now() - HOME_SNAPSHOT_TTL_MS - 60_000);

		const cache = new Map<string, Response>();
		const previousCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
		Object.defineProperty(globalThis, 'caches', {
			configurable: true,
			value: {
				default: {
					match: async (key: string) => cache.get(key)?.clone(),
					put: async (key: string, value: Response) => {
						cache.set(key, value);
					},
				},
			},
		});
		t.after(() => {
			if (previousCaches) Object.defineProperty(globalThis, 'caches', previousCaches);
			else Reflect.deleteProperty(globalThis, 'caches');
		});

		let d1RoundTrips = 0;
		const origPrepare = search.prepare.bind(search);
		search.prepare = ((sql: string) => origPrepare(sql)) as any;
		search.batch = (async () => {
			d1RoundTrips++;
			throw new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.');
		}) as any;

		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const first = await app.request('/api/discovery/home?limit=8&language=en', {}, env);
		assert.equal(first.status, 200);
		assert.ok(((await first.json()) as any).data.rails.length >= 2);
		// Let any background refresh settle
		await new Promise((r) => setTimeout(r, 20));
		const attemptsAfterFirst = d1RoundTrips;
		assert.ok(attemptsAfterFirst <= 1, `expected at most 1 D1 refresh attempt, got ${attemptsAfterFirst}`);

		// Cold cache miss on a different query/limit during backoff must NOT touch D1 again
		const second = await app.request('/api/discovery/home?limit=6&language=ar', {}, env);
		assert.equal(second.status, 200);
		assert.equal(d1RoundTrips, attemptsAfterFirst);

		// Even with no snapshot at all and no global_settings, a D1 overload backs off and never repeats per request
		resetHomeCacheForTests();
		cache.clear();
		d1RoundTrips = 0;
		const noSnapshotEnv = { ...env, global_settings: undefined };
		const r1 = await app.request('/api/discovery/home?limit=8&language=en', {}, noSnapshotEnv);
		const r2 = await app.request('/api/discovery/home?limit=12&language=en', {}, noSnapshotEnv);
		const r3 = await app.request('/api/discovery/home?limit=4&language=ar', {}, noSnapshotEnv);
		assert.equal(r1.status, 200);
		assert.equal(r2.status, 200);
		assert.equal(r3.status, 200);
		assert.equal(d1RoundTrips, 1);
		assert.equal(r1.headers.get('Cache-Control'), 'no-store');
	});

	it('coalesces concurrent cold home requests into a single D1 read', async (t) => {
		resetHomeCacheForTests();
		t.after(resetHomeCacheForTests);
		const { search, env } = await library(80);
		await runDiscoveryRank(env, NOW);
		let batchCalls = 0;
		const origBatch = search.batch?.bind(search);
		search.batch = (async (stmts: any[]) => {
			batchCalls++;
			await new Promise((r) => setTimeout(r, 15));
			return origBatch ? origBatch(stmts) : Promise.all(stmts.map((s) => s.all()));
		}) as any;
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const [a, b] = await Promise.all([
			app.request('/api/discovery/home?limit=8&language=en', {}, env),
			app.request('/api/discovery/home?limit=8&language=en', {}, env),
		]);
		assert.equal(a.status, 200);
		assert.equal(b.status, 200);
		// readHomeRailsFromD1 runs 2 batch calls (meta/order + items) once for both concurrent requests
		assert.equal(batchCalls, 2);
	});

	it('caption_jobs status index covers waiting_budget count without table scan', () => {
		const search = new SqliteD1();
		const plan = search.db
			.prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) AS n, SUM(kind = 'translate') AS translate FROM caption_jobs WHERE status = 'waiting_budget'")
			.all() as Array<{ detail: string }>;
		assert.ok(plan.some((p) => p.detail.includes('idx_caption_jobs_status')), JSON.stringify(plan));
		assert.ok(!plan.some((p) => p.detail.startsWith('SCAN caption_jobs')), JSON.stringify(plan));
	});
});
