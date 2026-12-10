/**
 * Each pin's live status for the admin (lib/ranking/pinStatus.ts) over a real search index and a
 * real ranking run: it must say what the site actually serves. Featured pins are checked against
 * resolveFeatured (a signed-in viewer who already watched the pin, and guests, in English and
 * Arabic); slot pins against the home rows the real endpoint serves.
 */
import { describe, it } from 'node:test';
import { mutateFeaturedWithExposure } from '../../admin-api/src/lib/featured-exposure';
import assert from 'node:assert/strict';
import { syncSearchDocument, VideoCategory } from '@al-ummah/shared-types';
import { runDiscoveryRank } from '../src/lib/ranking/job';
import { resetFeaturedCacheForTests, resolveFeatured } from '../src/lib/ranking/featured';
import { FEATURED_PROPAGATION_MS, featuredPinStatuses, featuredTargets, pinStatusReport, slotPinStatuses, winReason } from '../src/lib/ranking/pinStatus';
import { DiscoveryHome } from '../src/endpoints/discovery/home';
import { TrendingGet } from '../src/endpoints/discovery/discovery';
import { resetHomeCacheForTests } from '../src/lib/ranking/homeCache';
import { MemoryBucket, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-10T12:00:00Z');
const LATER = NOW + 10 * 60_000;

function video(i: number, overrides: Record<string, unknown> = {}) {
	return videoFixture({
		id: `v${String(i).padStart(3, '0')}`,
		title: `Video ${i}`,
		titleLocalized: { en: `Video ${i}`, ar: `مرئي ${i}` },
		userId: `owner${i % 4}`,
		channelId: `ch${i % 4}`,
		language: i % 2 ? 'ar' : 'en',
		thumbnailUrl: `https://img.test/${i}.jpg`,
		duration: 600 + i,
		width: 1920,
		height: 1080,
		dateCreated: new Date(NOW - (i % 5) * DAY - i * 60_000).toISOString(),
		uploadStatus: 'ready',
		isPublic: true,
		...overrides,
	});
}

async function site(n = 30, overrides: (i: number) => Record<string, unknown> = () => ({})) {
	const search = new SqliteD1();
	const videos: Record<string, any> = {};
	for (let i = 0; i < n; i++) {
		const v = video(i, overrides(i));
		videos[v.id] = v;
		await syncSearchDocument(search as never, 'video', v.id, v, { version: 1 });
	}
	const env = {
		SEARCH_DB: search,
		NOTIFICATIONS_DB: createSqliteD1(),
		videos: new MemoryBucket(videos),
		watch_history: new MemoryBucket({}),
		profiles: new MemoryBucket({}),
		global_settings: new MemoryBucket(),
	} as any;
	// Home shows Recommended ('featured'), then New
	search.db.exec("INSERT INTO discovery_home_rails (rail, position, enabled, updated_at) VALUES ('featured', 1, 1, 0), ('new', 2, 1, 0), ('trending', 3, 0, 0), ('popular', 4, 0, 0), ('categories', 5, 0, 0)");
	await runDiscoveryRank(env, NOW - DAY);
	resetFeaturedCacheForTests();
	resetHomeCacheForTests();
	return { search, env, videos };
}

let seq = 0;
function featuredPin(search: SqliteD1, fields: { surface?: string; video: string; audience?: string; language?: string; priority?: number; startsAt?: number | null; changedAt?: number }) {
	const id = `fp-${++seq}`;
	const at = fields.changedAt ?? NOW - DAY + seq;
	search.db
		.prepare('INSERT INTO featured_pins (id, surface, video_id, audience, language, priority, starts_at, ends_at, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)')
		.run(id, fields.surface ?? 'home', fields.video, fields.audience ?? 'everyone', fields.language ?? 'any', fields.priority ?? 50, fields.startsAt ?? null, 'admin', at, at);
	return id;
}
function slotPin(search: SqliteD1, fields: { rail: string; video: string; position: number; changedAt?: number; startsAt?: number | null }) {
	const id = `sp-${++seq}`;
	const at = fields.changedAt ?? NOW - 2 * DAY + seq;
	search.db
		.prepare('INSERT INTO discovery_pins (id, rail, kind, target_id, position, starts_at, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
		.run(id, fields.rail, 'video', fields.video, fields.position, fields.startsAt ?? null, 'admin', at, 'admin', at);
	return id;
}
const watchedAll = async (env: any, userId: string, ids: string[]) => {
	for (const id of ids) await env.watch_history.put(`${userId}:${id}`, JSON.stringify({ percentageWatched: 100, completed: true, lastWatchedAt: new Date(NOW - DAY).toISOString() }));
};
const ALL = ['guests:en', 'signed_in:en', 'subscribers:en', 'guests:ar', 'signed_in:ar', 'subscribers:ar'];
const keys = (segments: Array<{ viewer: string; language: string }>) => segments.map((s) => `${s.viewer}:${s.language}`).sort();

describe('pin status (pure)', () => {
	it('targets: everyone is every kind of viewer in both languages; Arabic only is the Arabic half', () => {
		assert.deepEqual(keys(featuredTargets({ audience: 'everyone', language: 'any' }, true)), [...ALL].sort());
		assert.deepEqual(keys(featuredTargets({ audience: 'everyone', language: 'ar' }, true)), ['guests:ar', 'signed_in:ar', 'subscribers:ar']);
		assert.deepEqual(keys(featuredTargets({ audience: 'subscribers', language: 'any' }, false)), [], 'no channel: no subscriber to show it to');
		assert.deepEqual(keys(featuredTargets({ audience: 'guests', language: 'en' }, true)), ['guests:en']);
	});
	it('the winner wins by being made to win (higher priority) or by being the newest', () => {
		assert.equal(winReason({ priority: 51 }, { priority: 50 }), 'chosen');
		assert.equal(winReason({ priority: 50 }, { priority: 50 }), 'newest');
	});
});

describe('featured pin status: what the site serves', () => {
	it('a pin for everyone shows to everyone, also a signed-in viewer who watched it, on Home and Explore, in en and ar', async () => {
		const { search, env } = await site();
		const home = featuredPin(search, { surface: 'home', video: 'v003' });
		const explore = featuredPin(search, { surface: 'explore', video: 'v004' });
		await watchedAll(env, 'viewer-1', ['v003', 'v004']);
		const statuses = await featuredPinStatuses(env, LATER);
		for (const id of [home, explore]) {
			const s = statuses.find((x) => x.pinId === id)!;
			assert.equal(s.kind, 'showing', JSON.stringify(s));
			assert.deepEqual(keys(s.showingTo), [...ALL].sort());
			assert.ok(s.liveSince);
		}
		for (const [surface, videoId] of [['home', 'v003'], ['explore', 'v004']] as const) {
			for (const language of ['en', 'ar'] as const) {
				for (const userId of [null, 'viewer-1']) {
					resetFeaturedCacheForTests();
					const r = await resolveFeatured(env, surface, { userId, language }, { now: LATER });
					assert.equal(r.video?.id, videoId, `${surface} ${language} ${userId ?? 'guest'}: the site shows the pin the status says`);
				}
			}
		}
	});

	it('an Arabic-only pin shows to Arabic viewers only; the English half sees the automatic pick', async () => {
		const { search, env } = await site();
		const id = featuredPin(search, { video: 'v005', language: 'ar' });
		const s = (await featuredPinStatuses(env, LATER)).find((x) => x.pinId === id)!;
		assert.equal(s.kind, 'showing');
		assert.deepEqual(keys(s.showingTo), ['guests:ar', 'signed_in:ar', 'subscribers:ar']);
		const en = await resolveFeatured(env, 'home', { userId: null, language: 'en' }, { now: LATER, fresh: true });
		assert.notEqual(en.pinId, id);
	});

	it('two pins for the same viewers: the newest wins and the other says which pin beats it and why', async () => {
		const { search, env } = await site();
		const older = featuredPin(search, { video: 'v006', changedAt: NOW - 2 * DAY });
		const newer = featuredPin(search, { video: 'v007', changedAt: NOW - DAY });
		const statuses = await featuredPinStatuses(env, LATER);
		const lost = statuses.find((x) => x.pinId === older)!;
		assert.equal(statuses.find((x) => x.pinId === newer)!.kind, 'showing');
		assert.equal(lost.kind, 'not_showing');
		assert.equal(lost.reason, 'outranked');
		assert.ok(lost.beatenBy.length === 6 && lost.beatenBy.every((b) => b.pinId === newer && b.why === 'newest'), JSON.stringify(lost.beatenBy));
		// "Make this one win" raises its priority: then it wins, as chosen
		search.db.prepare('UPDATE featured_pins SET priority = 51 WHERE id = ?').run(older);
		const after = await featuredPinStatuses(env, LATER);
		assert.equal(after.find((x) => x.pinId === older)!.kind, 'showing');
		assert.ok(after.find((x) => x.pinId === newer)!.beatenBy.every((b) => b.pinId === older && b.why === 'chosen'));
		assert.equal((await resolveFeatured(env, 'home', { userId: null, language: 'en' }, { now: LATER, fresh: true })).pinId, older);
	});

	it('an Arabic pin and a pin for everyone: everyone-pin shows to English viewers only (partial)', async () => {
		const { search, env } = await site();
		const all = featuredPin(search, { video: 'v008', changedAt: NOW - 2 * DAY });
		const ar = featuredPin(search, { video: 'v009', language: 'ar', changedAt: NOW - DAY });
		const statuses = await featuredPinStatuses(env, LATER);
		const s = statuses.find((x) => x.pinId === all)!;
		assert.equal(s.kind, 'partial');
		assert.deepEqual(keys(s.showingTo), ['guests:en', 'signed_in:en', 'subscribers:en']);
		assert.ok(s.beatenBy.every((b) => b.language === 'ar' && b.pinId === ar));
	});

	it('not public, scheduled, just changed: each says so', async () => {
		const { search, env, videos } = await site();
		env.videos.store.set('v010', JSON.stringify({ ...videos.v010, isPublic: false }));
		const hidden = featuredPin(search, { video: 'v010' });
		const later = featuredPin(search, { video: 'v011', startsAt: LATER + DAY });
		const fresh = featuredPin(search, { video: 'v012', audience: 'guests', changedAt: LATER - 30_000 });
		const statuses = await featuredPinStatuses(env, LATER);
		assert.equal(statuses.find((x) => x.pinId === hidden)!.reason, 'video_not_public');
		assert.equal(statuses.find((x) => x.pinId === later)!.kind, 'scheduled');
		const updating = statuses.find((x) => x.pinId === fresh)!;
		assert.equal(updating.kind, 'updating');
		assert.equal(updating.updatingUntil, new Date(LATER - 30_000 + FEATURED_PROPAGATION_MS).toISOString());
		assert.deepEqual(keys(updating.showingTo), ['guests:ar', 'guests:en']);
	});
});

describe('slot pin status: the home rows the site serves', () => {
	it('a pin in Recommended slot 2 shows there on Home in en and ar, as the endpoint serves it', async () => {
		const { search, env } = await site();
		const id = slotPin(search, { rail: 'featured', video: 'v020', position: 2 });
		await runDiscoveryRank(env, NOW);
		resetHomeCacheForTests();
		const s = (await slotPinStatuses(env, LATER, { active: false, finished: [] })).find((x) => x.pinId === id)!;
		assert.equal(s.kind, 'showing', JSON.stringify(s));
		assert.deepEqual(s.slots, { en: 2, ar: 2 });
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		for (const language of ['en', 'ar']) {
			const rails = ((await (await app.request(`/api/discovery/home?limit=12&language=${language}`, {}, env)).json()) as any).data.rails;
			assert.equal(rails.find((r: any) => r.key === 'featured').data[1].id, 'v020', language);
		}
	});

	it('two pins on one slot: the newest takes it, the other moves down and names the winner', async () => {
		const { search, env } = await site();
		const older = slotPin(search, { rail: 'new', video: 'v021', position: 1, changedAt: NOW - 3 * DAY });
		const newer = slotPin(search, { rail: 'new', video: 'v022', position: 1, changedAt: NOW - 2 * DAY });
		await runDiscoveryRank(env, NOW);
		resetHomeCacheForTests();
		const statuses = await slotPinStatuses(env, LATER, { active: false, finished: [] });
		assert.deepEqual(statuses.find((x) => x.pinId === newer)!.slots, { en: 1, ar: 1 });
		const lost = statuses.find((x) => x.pinId === older)!;
		assert.deepEqual(lost.slots, { en: 2, ar: 2 });
		assert.ok(lost.beatenBy.length > 0 && lost.beatenBy.every((b) => b.pinId === newer && b.why === 'newest'));
	});

	it('a Short pinned to a row that leaves Shorts out, a row switched off, a pin not ranked yet: each says why', async () => {
		const { search, env } = await site(30, (i) => (i === 23 ? { isShort: true, duration: 45, width: 1080, height: 1920 } : {}));
		const short = slotPin(search, { rail: 'featured', video: 'v023', position: 1 });
		const off = slotPin(search, { rail: 'popular', video: 'v024', position: 1 });
		await runDiscoveryRank(env, NOW);
		const pending = slotPin(search, { rail: 'new', video: 'v025', position: 3, changedAt: NOW + 60_000 });
		const statuses = await slotPinStatuses(env, LATER, { active: false, finished: [] });
		const byId = (id: string) => statuses.find((x) => x.pinId === id)!;
		assert.equal(byId(short).kind, 'not_showing');
		assert.equal(byId(short).reason, 'short');
		assert.equal(byId(off).reason, 'rail_off_home');
		assert.equal(byId(pending).reason, 'not_ranked');
		// A run on its way: updating, not "not showing"
		assert.equal((await slotPinStatuses(env, LATER, { active: true, finished: [] })).find((x) => x.pinId === pending)!.kind, 'updating');
	});

	it('the report lists featured and slot pins together', async () => {
		const { search, env } = await site();
		const f = featuredPin(search, { video: 'v001' });
		const p = slotPin(search, { rail: 'featured', video: 'v002', position: 1 });
		const report = await pinStatusReport(env, LATER);
		assert.ok(report.pins.some((x) => x.pinId === f && x.source === 'featured'));
		assert.ok(report.pins.some((x) => x.pinId === p && x.source === 'slot'));
	});
});

describe('public placement regressions', () => {
	it('reports each Explore content filter and the default weekly list as served', async () => {
		const { search, env } = await site();
		const id = slotPin(search, { rail: 'explore', video: 'v004', position: 3 });
		await runDiscoveryRank(env, NOW);
		const status = (await slotPinStatuses(env, LATER, { active: false, finished: [] })).find(s => s.pinId === id)!;
		assert.deepEqual(status.exploreSlots, { all: 3, en: 3, ar: null });
		const app = buildApp((r: any) => r.get('/api/trending', TrendingGet));
		for (const filter of ['all', 'en', 'ar'] as const) {
			const query = '/api/trending?period=week&limit=12' + (filter === 'all' ? '' : '&language=' + filter);
			const body = await (await app.request(query, {}, env)).json() as any;
			const slot = body.data.findIndex((v: any) => v.id === 'v004') + 1;
			assert.equal(status.exploreSlots![filter], slot || null);
		}
	});

	it('reports a category pin only when Home renders its category', async () => {
		const category = Object.values(VideoCategory)[0];
		const { search, env } = await site(30, () => ({ category }));
		const id = slotPin(search, { rail: 'category:' + category, video: 'v008', position: 2 });
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		for (const enabled of [0, 1]) {
			search.db.prepare("UPDATE discovery_home_rails SET enabled = (rail = 'categories' AND ? = 1)").run(enabled);
			await runDiscoveryRank(env, NOW + enabled);
			resetHomeCacheForTests();
			const status = (await slotPinStatuses(env, LATER, { active: false, finished: [] })).find(s => s.pinId === id)!;
			const body = await (await app.request('/api/discovery/home?language=en&limit=12', {}, env)).json() as any;
			const row = body.data.rails.find((r: any) => r.key === 'categories' && r.category === category);
			assert.equal(status.slots?.en, enabled ? 2 : null);
			assert.equal(row?.data[1]?.id, enabled ? 'v008' : undefined);
		}
	});

	it('drops a newly private pin and shifts the next public pin up', async () => {
		const { search, env, videos } = await site(5);
		const first = slotPin(search, { rail: 'featured', video: 'v002', position: 1 });
		const second = slotPin(search, { rail: 'featured', video: 'v004', position: 5 });
		await runDiscoveryRank(env, NOW);
		await env.videos.put('v002', JSON.stringify({ ...videos.v002, isPublic: false }));
		const statuses = await slotPinStatuses(env, LATER, { active: false, finished: [] });
		assert.equal(statuses.find(s => s.pinId === first)?.kind, 'not_showing');
		assert.deepEqual(statuses.find(s => s.pinId === second)?.slots, { en: 4, ar: 4 });
		const app = buildApp((r: any) => r.get('/api/discovery/home', DiscoveryHome));
		const body = await (await app.request('/api/discovery/home?language=en&limit=12', {}, env)).json() as any;
		assert.equal(body.data.rails[0].data[3].id, 'v004');
	});

	it('attributes a pin displaced beyond the visible row to the eligible winner', async () => {
		const { search, env } = await site(60, i => i === 23 ? { isShort: true, duration: 45, width: 1080, height: 1920 } : {});
		const loser = slotPin(search, { rail: 'featured', video: 'v020', position: 12 });
		const winner = slotPin(search, { rail: 'featured', video: 'v021', position: 12 });
		slotPin(search, { rail: 'featured', video: 'v023', position: 12 });
		await runDiscoveryRank(env, NOW);
		const statuses = await slotPinStatuses(env, LATER, { active: false, finished: [] });
		const lost = statuses.find(s => s.pinId === loser)!;
		assert.deepEqual(lost.slots, { en: null, ar: null });
		assert.deepEqual([...new Set(lost.beatenBy.map(b => b.pinId))], [winner]);
		assert.deepEqual(statuses.find(s => s.pinId === winner)?.beatenBy, []);
	});

	it('reports cross-channel subscriber overrides and dates the newly exposed winner', async () => {
		const { search, env } = await site();
		const a = featuredPin(search, { video: 'v004' });
		const b = featuredPin(search, { video: 'v005', audience: 'subscribers', priority: 51 });
		const current = async () => (await featuredPinStatuses(env, LATER)).find(s => s.pinId === a)!;
		const partial = await current();
		assert.equal(partial.kind, 'partial');
		assert.deepEqual([...new Set(partial.beatenBy.map(s => s.pinId))], [b]);
		for (const column of ['ends_at', 'deleted_at']) {
			search.db.prepare(`UPDATE featured_pins SET ends_at = NULL, ${column} = ? WHERE id = ?`).run(NOW, b);
			assert.equal((await current()).liveSince, new Date(NOW + FEATURED_PROPAGATION_MS).toISOString());
		}
	});
});

for (const [from, to] of [[51, 49], [10, 9]]) {
	it(`dates the priority-50 pin correctly when its competitor changes from ${from} to ${to}`, async () => {
		const { search, env, videos } = await site();
		const older = featuredPin(search, { video: 'v004', priority: 50 });
		const competitor = featuredPin(search, { video: 'v005', priority: from });
		const status = async (at: number) => (await featuredPinStatuses(env, at)).find(pin => pin.pinId === older)!;
		const before = await status(NOW);
		await mutateFeaturedWithExposure(search, 'home', NOW, 'v005', async id => videos[id].channelId, [
			search.prepare('UPDATE featured_pins SET priority = ?, updated_at = ? WHERE id = ?').bind(to, NOW, competitor),
		]);
		const after = await status(NOW + 1000);
		if (from === 51) {
			assert.equal(before.kind, 'not_showing');
			const visibleSince = new Date(NOW + FEATURED_PROPAGATION_MS).toISOString();
			assert.equal(after.kind, 'updating');
			assert.equal(after.updatingUntil, visibleSince);
			assert.equal((await status(LATER)).liveSince, visibleSince);
		} else {
			assert.equal(before.kind, 'showing');
			assert.ok(before.liveSince);
			assert.equal(after.kind, 'showing');
			assert.equal(after.liveSince, before.liveSince);
		}
	});
}

it('attributes a duplicate Explore pin to the Trending pin that claimed the same video', async () => {
	const { search, env } = await site();
	const explore = slotPin(search, { rail: 'explore', video: 'v004', position: 1 });
	const trending = slotPin(search, { rail: 'trending', video: 'v004', position: 1 });
	await runDiscoveryRank(env, NOW);
	const statuses = await slotPinStatuses(env, LATER, { active: false, finished: [] });
	const lost = statuses.find(pin => pin.pinId === explore)!;
	assert.equal(lost.kind, 'not_showing');
	assert.equal(lost.reason, 'duplicate');
	assert.deepEqual([...new Set(lost.beatenBy.map(b => b.pinId))], [trending]);
	assert.deepEqual(lost.exploreSlots, { all: null, en: null, ar: null });
});

for (const exploreVideo of ['v004', 'v005']) {
	it(`attributes the older Trending pin on v004 to the newer Explore pin on ${exploreVideo}`, async () => {
		const { search, env } = await site();
		const trending = slotPin(search, { rail: 'trending', video: 'v004', position: 1 });
		const explore = slotPin(search, { rail: 'explore', video: exploreVideo, position: 1 });
		await runDiscoveryRank(env, NOW);
		const statuses = await slotPinStatuses(env, LATER, { active: false, finished: [] });
		const lost = statuses.find(pin => pin.pinId === trending)!;
		assert.deepEqual([...new Set(lost.beatenBy.map(b => b.pinId))], [explore]);
		assert.equal(lost.reason, 'rail_off_home');
		assert.deepEqual(lost.slots, { en: null, ar: null });
	});
}

it('records a newly exposed subscriber group even when the pin was already partially visible', async () => {
	const { search, env, videos } = await site();
	const main = featuredPin(search, { video: 'v004', priority: 50 });
	const a = featuredPin(search, { video: 'v005', priority: 51, audience: 'subscribers' });
	featuredPin(search, { video: 'v006', priority: 52, audience: 'subscribers' });
	const current = async (at: number) => (await featuredPinStatuses(env, at)).find(pin => pin.pinId === main)!;
	assert.equal((await current(NOW)).kind, 'partial');
	await mutateFeaturedWithExposure(search, 'home', NOW, 'v005', async id => videos[id].channelId, [
		search.prepare('UPDATE featured_pins SET priority = 49, updated_at = ? WHERE id = ?').bind(NOW, a),
	]);
	assert.equal((await current(LATER)).kind, 'partial');
	assert.equal((await current(LATER)).liveSince, new Date(NOW + FEATURED_PROPAGATION_MS).toISOString());
});

it('includes a competitor added during the visibility lookup when recording exposure', async () => {
	const { search, videos } = await site();
	const older = featuredPin(search, { video: 'v004', priority: 50 });
	const leader = featuredPin(search, { video: 'v005', priority: 51 });
	let added = false;
	await mutateFeaturedWithExposure(search, 'home', NOW, 'v005', async id => {
		if (!added) {
			added = true;
			featuredPin(search, { video: 'v006', priority: 52 });
		}
		return videos[id].channelId;
	}, [search.prepare('UPDATE featured_pins SET priority = 49 WHERE id = ?').bind(leader)]);
	assert.equal(search.db.prepare('SELECT value FROM search_meta WHERE key = ?').get('featured:exposed:' + older), undefined);
	assert.equal(search.db.prepare('SELECT priority FROM featured_pins WHERE id = ?').get(leader)?.priority, 49);
});
