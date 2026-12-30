/**
 * The featured video (wiki AUN-FEED-RANKING §3, rollout phase 1; FR-D F1–F12) over a real search
 * index (node:sqlite with every search migration, 0145 included) after a real ranking run: the
 * automatic pick, manual pins by audience, language and priority, the fallback when no pin
 * applies, unavailable pins, pins a viewer already watched (they still show: owner, 2026-12-10), pins on
 * a surface left on Automatic (they show too), the never list, the 10-minute pin check and the endpoint.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FEATURED_KEEP_DAYS, syncSearchDocument } from '@al-ummah/shared-types';
import { runDiscoveryRank } from '../src/lib/ranking/job';
import {
	autoEligible,
	checkFeaturedPins,
	orderPins,
	pinActive,
	pinMatches,
	resetFeaturedCacheForTests,
	resolveFeatured,
	rotationOrder,
} from '../src/lib/ranking/featured';
import { resetKeptFeaturedForTests } from '../src/lib/ranking/featured-kept';
import { channelIdMiddleware } from '../src/middleware/auth';
import { railPage } from '../src/lib/ranking/serve';
import { subscribe } from '../src/lib/subscription-store';
import { DiscoveryFeatured, featuredCachePolicy } from '../src/endpoints/discovery/featured';
import { createDiscoveryInternalRouter } from '../src/endpoints/discovery/discoveryInternal';
import { MemoryBucket, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-03T12:00:00Z');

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

async function site(n = 16, overrides: (i: number) => Record<string, unknown> = () => ({})) {
	const search = new SqliteD1();
	const notifications = createSqliteD1();
	const videos: Record<string, any> = {};
	for (let i = 0; i < n; i++) {
		const v = video(i, overrides(i));
		videos[v.id] = v;
		await syncSearchDocument(search as never, 'video', v.id, v, { version: 1 });
	}
	const env = {
		SEARCH_DB: search,
		NOTIFICATIONS_DB: notifications,
		videos: new MemoryBucket(videos),
		watch_history: new MemoryBucket({}),
		profiles: new MemoryBucket({}),
	} as any;
	await runDiscoveryRank(env, NOW);
	return { search, env, videos };
}

let pinSeq = 0;
function pin(search: SqliteD1, fields: { surface?: string; video: string; audience?: string; language?: string; priority?: number; startsAt?: number | null; endsAt?: number | null; deletedAt?: number | null; createdAt?: number }) {
	const id = `pin-${++pinSeq}`;
	search.db
		.prepare(
			'INSERT INTO featured_pins (id, surface, video_id, audience, language, priority, starts_at, ends_at, created_by, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
		)
		.run(id, fields.surface ?? 'home', fields.video, fields.audience ?? 'everyone', fields.language ?? 'any', fields.priority ?? 50, fields.startsAt ?? null, fields.endsAt ?? null, 'admin', fields.createdAt ?? NOW - DAY + pinSeq, NOW, fields.deletedAt ?? null);
	return id;
}
const manual = (search: SqliteD1, surface = 'home') =>
	search.db.prepare("INSERT INTO featured_settings (surface, mode, updated_at) VALUES (?, 'manual', ?) ON CONFLICT (surface) DO UPDATE SET mode = 'manual'").run(surface, NOW);

const guest = (language: 'en' | 'ar' = 'en') => ({ userId: null, language });

beforeEach(() => {
	resetFeaturedCacheForTests();
	resetKeptFeaturedForTests();
});

describe('featured rules (pure)', () => {
	it('a pin is active inside its schedule only', () => {
		assert.equal(pinActive({ starts_at: null, ends_at: null }, NOW), true);
		assert.equal(pinActive({ starts_at: NOW + 1, ends_at: null }, NOW), false);
		assert.equal(pinActive({ starts_at: null, ends_at: NOW }, NOW), false);
	});

	it('audience × language (F4); guests count as not subscribed', () => {
		const g = { signedIn: false, language: 'ar' as const, subscribed: false };
		const s = { signedIn: true, language: 'en' as const, subscribed: true };
		assert.equal(pinMatches({ audience: 'guests', language: 'any' }, g), true);
		assert.equal(pinMatches({ audience: 'guests', language: 'en' }, g), false);
		assert.equal(pinMatches({ audience: 'signed_in', language: 'any' }, g), false);
		assert.equal(pinMatches({ audience: 'not_subscribed', language: 'ar' }, g), true);
		assert.equal(pinMatches({ audience: 'subscribers', language: 'en' }, s), true);
		assert.equal(pinMatches({ audience: 'not_subscribed', language: 'any' }, s), false);
	});

	it('highest priority wins, ties go to the newest pin (F11)', () => {
		const order = orderPins([
			{ id: 'a', priority: 50, created_at: 1 },
			{ id: 'b', priority: 90, created_at: 1 },
			{ id: 'c', priority: 50, created_at: 2 },
		]);
		assert.deepEqual(order.map((p) => p.id), ['b', 'c', 'a']);
	});

	it('the automatic pick never takes Shorts, short, portrait, old or never-listed videos (F7, F8, F9)', () => {
		const v = video(1) as any;
		const never = new Set<string>();
		assert.equal(autoEligible(v, never, NOW, 7), true);
		assert.equal(autoEligible({ ...v, isShort: true }, never, NOW, 7), false);
		assert.equal(autoEligible({ ...v, duration: 90 }, never, NOW, 7), false);
		assert.equal(autoEligible({ ...v, width: 1080, height: 1920 }, never, NOW, 7), false);
		assert.equal(autoEligible({ ...v, dateCreated: new Date(NOW - 10 * DAY).toISOString() }, never, NOW, 7), false);
		assert.equal(autoEligible({ ...v, dateCreated: new Date(NOW - 10 * DAY).toISOString() }, never, NOW, 30), true);
		assert.equal(autoEligible(v, new Set([v.id]), NOW, 7), false);
		assert.equal(autoEligible({ ...v, isPublic: false }, never, NOW, 7), false);
	});

	it('the rotation is stable within 6 hours and only reorders the top 5 (F3)', () => {
		const ranked = Array.from({ length: 9 }, (_, i) => ({ id: `x${i}` }));
		const a = rotationOrder(ranked, 'home:en:1').map((v) => v.id);
		assert.deepEqual(rotationOrder(ranked, 'home:en:1').map((v) => v.id), a);
		assert.equal(a.length, 5);
		assert.deepEqual([...a].sort(), ['x0', 'x1', 'x2', 'x3', 'x4']);
	});
});

describe('resolveFeatured', () => {
	it('Automatic by default (F1): every guest of a language gets the same recent landscape pick', async () => {
		const { env } = await site(16, (i) => (i === 0 ? { isShort: true } : {}));
		const a = await resolveFeatured(env, 'home', guest('en'), { now: NOW });
		const b = await resolveFeatured(env, 'home', guest('en'), { now: NOW + 60 * 60 * 1000 });
		assert.equal(a.mode, 'automatic');
		assert.equal(a.source, 'automatic');
		assert.equal(a.fallback, false);
		assert.ok(a.video);
		assert.notEqual(a.video!.id, 'v000');
		assert.equal(b.video!.id, a.video!.id);
	});

	it('revalidates only the winning warm candidate and skips a video made private since ranking', async () => {
		const { env } = await site();
		const first = await resolveFeatured(env, 'home', guest('en'), { now: NOW });
		assert.ok(first.video);
		const before = env.videos.calls;
		const warm = await resolveFeatured(env, 'home', guest('en'), { now: NOW + 1 });
		assert.equal(warm.video?.id, first.video.id);
		assert.equal(env.videos.calls - before, 1);
		await env.videos.put(first.video.id, JSON.stringify({ ...first.video, isPublic: false }));
		const next = await resolveFeatured(env, 'home', guest('en'), { now: NOW + 2 });
		assert.equal(next.source, 'automatic');
		assert.ok(next.video);
		assert.notEqual(next.video.id, first.video.id);
	});

	it('tries the 30-day ranking when the sole cached seven-day candidate becomes private', async () => {
		const { env } = await site(2, (i) => ({ dateCreated: new Date(NOW - (i ? 8 : 1) * DAY).toISOString(), language: 'en' }));
		const first = await resolveFeatured(env, 'home', guest('en'), { now: NOW });
		assert.equal(first.video?.id, 'v000');
		await env.videos.put('v000', JSON.stringify({ ...env.videos.read('v000'), isPublic: false }));
		const before = env.videos.calls;
		const result = await resolveFeatured(env, 'home', guest('en'), { now: NOW + 1 });
		assert.equal(result.source, 'automatic');
		assert.equal(result.video?.id, 'v001');
		assert.equal(env.videos.calls - before, 2, 'each candidate revalidated once across both pools');
	});

	it('gates on channel-wide quality, including a video that would pass on its own, and accepts Q = 0.5', async () => {
		const { env } = await site(3, i => ({
			channelId: i < 2 ? 'weak' : 'complete',
			...(i === 1 ? { language: 'en', titleLocalized: undefined } : {}),
		}));
		const page = await railPage(env, { rail: 'top', scope: 'lang:en', limit: 3, featuredSignals: true });
		assert.deepEqual(page?.entries.map(e => e.channelQuality).sort(), [0.425, 0.425, 0.5]);
		const pick = await resolveFeatured(env, 'home', guest(), { now: NOW });
		assert.deepEqual([pick.source, pick.video?.id], ['automatic', 'v002']);
	});

	it('uses the measured thumbnail dimensions, including on the warm ranking; old snapshots still yield a hero', async () => {
		const check = (width: number, height: number) => ({ outcome: 'ok', thumbnail: { width, height } });
		const { search, env, videos } = await site(2, i => ({ thumbnailCheck: i ? check(1280, 720) : check(640, 360) }));
		const first = await resolveFeatured(env, 'home', guest(), { now: NOW });
		assert.deepEqual([first.source, first.video?.id], ['automatic', 'v001']);
		await env.videos.put('v001', JSON.stringify({ ...videos.v001, thumbnailCheck: check(1280, 719) }));
		assert.equal((await resolveFeatured(env, 'home', guest(), { now: NOW + 1 })).source, 'newest');

		search.db.exec("DELETE FROM search_meta WHERE key LIKE 'discovery:channel-quality:%'");
		await env.videos.put('v001', JSON.stringify({ ...videos.v001, thumbnailCheck: undefined, width: undefined, height: undefined }));
		const legacy = await resolveFeatured(env, 'home', guest(), { now: NOW, fresh: true });
		assert.deepEqual([legacy.source, legacy.video?.id], ['automatic', 'v001']);
	});

	it('excludes the acting channel from both the newest rail and the pre-ranking index fallback', async () => {
		const { env, search } = await site(2, () => ({ dateCreated: new Date(NOW - 60 * DAY).toISOString() }));
		const viewer = { userId: 'u', actingChannelId: 'ch0', language: 'en' as const };
		for (const clear of [false, true]) {
			if (clear) search.db.exec('DELETE FROM discovery_rails');
			const result = await resolveFeatured(env, 'home', viewer, { now: NOW, fresh: true });
			assert.deepEqual([result.source, result.video?.id], ['newest', 'v001']);
		}
		env.videos.store.delete('v001');
		assert.equal((await resolveFeatured(env, 'home', viewer, { now: NOW, fresh: true })).video, null);
	});

	it('boosts only the acting channel’s own subscriptions, including subscriptions made by another delegate', async () => {
		const { env } = await site(2, () => ({ dateCreated: new Date(NOW).toISOString(), language: 'en' }));
		await subscribe(env.NOTIFICATIONS_DB, { id: 'ch0' }, { userId: 'u' }, NOW);
		await subscribe(env.NOTIFICATIONS_DB, { id: 'ch1' }, { userId: 'delegate', channelId: 'studio' }, NOW);
		const viewer = { userId: 'u', language: 'en' as const };
		assert.equal((await resolveFeatured(env, 'home', viewer, { now: NOW })).video?.id, 'v000');
		const acting = { ...viewer, actingChannelId: 'studio' };
		assert.equal((await resolveFeatured(env, 'home', acting, { now: NOW })).video?.id, 'v001');
		env.NOTIFICATIONS_DB = undefined;
		await env.profiles.put('u', JSON.stringify({ subscribedTo: ['ch0'] }));
		env.channels = new MemoryBucket({ ch1: { subscriptions: [{ userId: 'delegate', channelId: 'studio' }] } });
		assert.equal((await resolveFeatured(env, 'home', acting, { now: NOW })).video?.id, 'v001');
	});

	it('Manual: the pin for this audience and language wins by priority; others see their own pin', async () => {
		const { search, env } = await site();
		manual(search);
		pin(search, { video: 'v003', audience: 'everyone', priority: 50 });
		const arGuests = pin(search, { video: 'v005', audience: 'guests', language: 'ar', priority: 80 });
		pin(search, { video: 'v007', audience: 'everyone', priority: 90, startsAt: NOW + DAY }); // scheduled: not yet
		const ar = await resolveFeatured(env, 'home', guest('ar'), { now: NOW });
		assert.equal(ar.source, 'pin');
		assert.equal(ar.pinId, arGuests);
		assert.equal(ar.video!.id, 'v005');
		const en = await resolveFeatured(env, 'home', guest('en'), { now: NOW, fresh: true });
		assert.equal(en.video!.id, 'v003');
		const signedIn = await resolveFeatured(env, 'home', guest('ar'), { now: NOW, fresh: true, anonymousSignedIn: true });
		assert.equal(signedIn.video!.id, 'v003');
		// Explore has no pins: the automatic pick
		const explore = await resolveFeatured(env, 'explore', guest('en'), { now: NOW, fresh: true });
		assert.equal(explore.source, 'automatic');
		assert.equal(explore.mode, 'automatic');
	});

	it('Manual with no pin for the viewer falls back to the automatic pick, never an empty frame', async () => {
		const { search, env } = await site();
		manual(search);
		pin(search, { video: 'v003', audience: 'signed_in' });
		const r = await resolveFeatured(env, 'home', guest('en'), { now: NOW });
		assert.equal(r.source, 'automatic');
		assert.equal(r.fallback, true);
		assert.ok(r.video);
	});

	it('a pin whose video is no longer public is skipped at once', async () => {
		const { search, env, videos } = await site();
		manual(search);
		pin(search, { video: 'v002', priority: 90 });
		pin(search, { video: 'v004', priority: 10 });
		await env.videos.put('v002', JSON.stringify({ ...videos.v002, isPublic: false }));
		const r = await resolveFeatured(env, 'home', guest('en'), { now: NOW });
		assert.equal(r.video!.id, 'v004');
	});

	it('a pin shows to a signed-in viewer who already watched it, on Home and Explore, in English and Arabic (owner, 2026-12-10)', async () => {
		// Production, 2026-12-10: the owner pinned a short ad and, signed in, had watched it to the end; F2 skipped it for them
		const { search, env } = await site();
		manual(search, 'home');
		manual(search, 'explore');
		const homePin = pin(search, { surface: 'home', video: 'v002', priority: 90 });
		pin(search, { surface: 'home', video: 'v004', priority: 10 });
		const explorePin = pin(search, { surface: 'explore', video: 'v006', priority: 50 });
		for (const id of ['v002', 'v006']) {
			await env.watch_history.put(`u1:${id}`, JSON.stringify({ videoId: id, percentageWatched: 100, completed: true, lastWatchedAt: new Date(NOW - 60_000).toISOString() }));
		}
		for (const language of ['en', 'ar'] as const) {
			const home = await resolveFeatured(env, 'home', { userId: 'u1', language }, { now: NOW, fresh: true });
			assert.deepEqual([home.source, home.pinId, home.video!.id], ['pin', homePin, 'v002'], `home ${language}`);
			const explore = await resolveFeatured(env, 'explore', { userId: 'u1', language }, { now: NOW, fresh: true });
			assert.deepEqual([explore.source, explore.pinId, explore.video!.id], ['pin', explorePin, 'v006'], `explore ${language}`);
			assert.equal((await resolveFeatured(env, 'home', guest(language), { now: NOW, fresh: true })).video!.id, 'v002');
		}
		// Paused history changes nothing either (R9)
		await env.profiles.put('u1', JSON.stringify({ watchHistoryPaused: true }));
		assert.equal((await resolveFeatured(env, 'home', { userId: 'u1', language: 'en' }, { now: NOW, fresh: true })).video!.id, 'v002');
	});

	it('the automatic pick still passes over what a signed-in viewer watched (R4)', async () => {
		const { env } = await site();
		const first = await resolveFeatured(env, 'home', { userId: 'u2', language: 'en' }, { now: NOW, fresh: true });
		assert.equal(first.source, 'automatic');
		await env.watch_history.put(`u2:${first.video!.id}`, JSON.stringify({ videoId: first.video!.id, percentageWatched: 100, completed: true, lastWatchedAt: new Date(NOW - 60_000).toISOString() }));
		const next = await resolveFeatured(env, 'home', { userId: 'u2', language: 'en' }, { now: NOW, fresh: true });
		assert.notEqual(next.video!.id, first.video!.id);
	});

	it('a live pin shows even when its surface is set to Automatic (owner, 2026-12-10)', async () => {
		// Production, 2026-12-10: Explore stayed on Automatic, so its pin was "kept but not shown"
		const { search, env } = await site();
		search.db.prepare("INSERT INTO featured_settings (surface, mode, updated_at) VALUES ('explore', 'automatic', ?)").run(NOW);
		const id = pin(search, { surface: 'explore', video: 'v008', audience: 'everyone', language: 'any' });
		for (const language of ['en', 'ar'] as const) {
			for (const viewer of [guest(language), { userId: 'u3', language }]) {
				const r = await resolveFeatured(env, 'explore', viewer, { now: NOW, fresh: true });
				assert.deepEqual([r.mode, r.source, r.pinId, r.video!.id, r.fallback], ['automatic', 'pin', id, 'v008', false]);
			}
		}
		// Home has no pins: its automatic pick, and no fallback
		const home = await resolveFeatured(env, 'home', guest('en'), { now: NOW, fresh: true });
		assert.deepEqual([home.source, home.fallback], ['automatic', false]);
	});

	it('expired and removed pins are gone (no fallback flag); a live pin whose video was deleted is skipped (fallback)', async () => {
		const { search, env } = await site();
		pin(search, { video: 'v003', endsAt: NOW - 60_000 });
		pin(search, { video: 'v004', deletedAt: NOW - 60_000 });
		resetFeaturedCacheForTests();
		const none = await resolveFeatured(env, 'home', { userId: null, language: 'en' }, { now: NOW });
		assert.deepEqual([none.source, none.fallback], ['automatic', false], 'an expired or removed pin is not a live pin');
		const gone = pin(search, { video: 'v006' });
		env.videos.store.delete('v006');
		resetFeaturedCacheForTests();
		const skipped = await resolveFeatured(env, 'home', { userId: null, language: 'en' }, { now: NOW });
		assert.notEqual(skipped.pinId, gone);
		assert.deepEqual([skipped.source, skipped.fallback], ['automatic', true], 'a live pin applies but its video is gone: the automatic pick stands in');
	});

	it('live pins none of which is for this viewer: the automatic pick, flagged as standing in', async () => {
		const { search, env } = await site();
		pin(search, { surface: 'explore', video: 'v003', audience: 'guests' });
		const r = await resolveFeatured(env, 'explore', { userId: 'u4', language: 'en' }, { now: NOW, fresh: true });
		assert.deepEqual([r.source, r.fallback], ['automatic', true]);
	});

	it('a subscribers-only pin shows to subscribers of its channel only', async () => {
		const { search, env } = await site();
		manual(search);
		pin(search, { video: 'v001', audience: 'subscribers', priority: 90 }); // channel ch1
		pin(search, { video: 'v004', priority: 10 });
		await env.profiles.put('fan', JSON.stringify({ subscribedTo: ['ch1'] }));
		assert.equal((await resolveFeatured(env, 'home', { userId: 'fan', language: 'en' }, { now: NOW })).video!.id, 'v001');
		assert.equal((await resolveFeatured(env, 'home', { userId: 'other', language: 'en' }, { now: NOW })).video!.id, 'v004');
	});

	it('the never list keeps a video out of the automatic pick but a pin may still show it (F8)', async () => {
		const { search, env } = await site(6);
		const first = await resolveFeatured(env, 'home', guest('en'), { now: NOW });
		search.db.prepare("INSERT INTO featured_never (video_id, created_by, created_at) VALUES (?, 'admin', ?)").run(first.video!.id, NOW);
		const next = await resolveFeatured(env, 'home', guest('en'), { now: NOW, fresh: true });
		assert.notEqual(next.video!.id, first.video!.id);
		manual(search);
		pin(search, { video: first.video!.id });
		assert.equal((await resolveFeatured(env, 'home', guest('en'), { now: NOW, fresh: true })).video!.id, first.video!.id);
	});

	it('nothing recent enough: the newest ready landscape video (last resort)', async () => {
		const { env } = await site(4, () => ({ dateCreated: new Date(NOW - 90 * DAY).toISOString() }));
		const r = await resolveFeatured(env, 'home', guest('en'), { now: NOW });
		assert.equal(r.source, 'newest');
		assert.ok(r.video);
	});

	it('before the first ranking run (no rails): the newest public landscape video from the index, never an empty top', async () => {
		const search = new SqliteD1();
		const videos: Record<string, any> = {};
		// v000 en portrait (newest), v001 ar landscape, v002 en landscape, v003 en landscape but private
		const all = [video(0, { width: 1080, height: 1920 }), video(1), video(2), video(3, { language: 'en', isPublic: false })];
		for (const v of all) {
			videos[v.id] = v;
			await syncSearchDocument(search as never, 'video', v.id, v, { version: 1 });
		}
		const env = { SEARCH_DB: search, NOTIFICATIONS_DB: createSqliteD1(), videos: new MemoryBucket(videos), watch_history: new MemoryBucket({}), profiles: new MemoryBucket({}) } as any;
		const en = await resolveFeatured(env, 'home', guest('en'), { now: NOW, fresh: true });
		assert.equal(en.source, 'newest');
		assert.equal(en.video?.id, 'v002');
		const ar = await resolveFeatured(env, 'explore', guest('ar'), { now: NOW, fresh: true });
		assert.equal(ar.video?.id, 'v001');
	});
});

describe('pin check (every 10 minutes)', () => {
	it('purges rail pins by the end-time index only after the full retention window', async () => {
		const { search, env } = await site(0);
		const insert = search.db.prepare(
			"INSERT INTO discovery_pins (id, rail, kind, target_id, starts_at, ends_at, created_by, created_at, updated_at) VALUES (?, 'new', 'video', ?, ?, ?, 'admin', ?, ?)",
		);
		const boundary = NOW + FEATURED_KEEP_DAYS * DAY;
		const future = boundary + DAY;
		const add = (id: string, start: number | null, end: number | null) => insert.run(id, id, start, end, NOW - DAY, NOW - DAY);
		add('ended', null, NOW);
		add('open', null, null);
		add('live', NOW - DAY, future);
		add('scheduled', future, future + DAY);
		add('scheduled-open', future, null);

		search.trace = [];
		assert.equal((await checkFeaturedPins(env, boundary)).purged, 0);
		assert.equal(search.count('discovery_pins'), 5);
		assert.equal((await checkFeaturedPins(env, boundary + 1)).purged, 1);
		const remaining = search.db.prepare('SELECT id FROM discovery_pins ORDER BY id').all();
		assert.deepEqual(remaining.map((row) => row.id), ['live', 'open', 'scheduled', 'scheduled-open']);

		const purge = search.trace.find((query) => /DELETE FROM discovery_pins/i.test(query.sql));
		assert.ok(purge);
		assert.match(search.plan(purge).join(' '), /SEARCH discovery_pins USING INDEX idx_discovery_pins_ends_at .*ends_at</);
	});

	it('still checks live featured pins if purging expired rail pins fails', async () => {
		const { search, env, videos } = await site();
		pin(search, { video: 'v002' });
		pin(search, { video: 'v004', endsAt: NOW - 31 * DAY });
		await env.videos.put('v002', JSON.stringify({ ...videos.v002, uploadStatus: 'processing' }));
		const baseDb = env.SEARCH_DB;
		const failingDb = {
			...baseDb,
			prepare(sql: string) {
				if (/DELETE FROM discovery_pins/i.test(sql)) {
					return {
						bind() {
							return {
								async run() {
									throw new Error('D1 transient failure');
								},
							};
						},
					};
				}
				return baseDb.prepare(sql);
			},
		};
		const r = await checkFeaturedPins({ ...env, SEARCH_DB: failingDb } as any, NOW);
		assert.equal(r.checked, 1);
		assert.equal(r.unavailable, 1);
		assert.equal(r.purged, 1);
	});

	it('flags a live pin whose video is not public and purges rows removed or expired 30+ days ago', async () => {
		const { search, env, videos } = await site();
		pin(search, { video: 'v002' });
		pin(search, { video: 'v003', deletedAt: NOW - 31 * DAY });
		pin(search, { video: 'v004', endsAt: NOW - 31 * DAY });
		pin(search, { video: 'v005', deletedAt: NOW - DAY }); // restorable: kept
		await env.videos.put('v002', JSON.stringify({ ...videos.v002, uploadStatus: 'processing' }));
		const r = await checkFeaturedPins(env, NOW);
		assert.equal(r.unavailable, 1);
		assert.equal(r.purged, 2);
		const left = search.db.prepare('SELECT video_id FROM featured_pins ORDER BY video_id').all() as Array<{ video_id: string }>;
		assert.deepEqual(left.map((x) => x.video_id), ['v002', 'v005']);
	});
});

function featuredApp(userId?: string) {
	return buildApp(router => {
		router.use('/api/discovery/featured', featuredCachePolicy);
		router.use('/api/*', channelIdMiddleware);
		router.get('/api/discovery/featured', DiscoveryFeatured);
	}, userId ? { userId } : null);
}

describe('GET /api/discovery/featured', () => {
	// Pin Date/Date.now() to NOW so tests never straddle a 6-hour guest rotation boundary
	// or age out of the 7/30-day automatic eligibility window as calendar time advances.
	beforeEach((t) => {
		t.mock.timers.enable({ apis: ['Date'], now: NOW });
	});

	it('uses the verified active channel, skips its top video, and honors an explicit pin', async () => {
		const { env, search } = await site(2, () => ({ dateCreated: new Date().toISOString(), language: 'en' }));
		const top = String(search.db.prepare("SELECT video_id FROM discovery_rail_items WHERE rail = 'top' AND scope = 'lang:en' AND position = 1").get()!.video_id);
		const own = top === 'v000' ? 'ch0' : 'ch1';
		const other = top === 'v000' ? 'v001' : 'v000';
		env.channels = new MemoryBucket({ [own]: { id: own, userId: 'owner' } });
		const request = (userId?: string, channelId = own) => featuredApp(userId).request('/api/discovery/featured', { headers: { channelId } }, env);

		const res = await request('owner');
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		const body = await res.json() as { data: { id: string }; metadata: { source: string } };
		assert.deepEqual([body.metadata.source, body.data.id], ['automatic', other]);
		const refused = await request('unrelated');
		assert.equal(refused.status, 403);
		assert.equal(refused.headers.get('cache-control'), 'private, no-store');
		assert.equal(refused.headers.get('vary'), 'Authorization, channelId');

		// Guests rotate across the top pool every 6 hours; passing channelId (even the winner's own)
		// must return the exact same cacheable guest pick as a plain guest request.
		const guestBaselineRes = await featuredApp().request('/api/discovery/featured', {}, env);
		assert.equal(guestBaselineRes.status, 200);
		const guestBaseline = await guestBaselineRes.json() as typeof body;
		const guestWinnerChannel = guestBaseline.data.id === 'v000' ? 'ch0' : 'ch1';
		const guestWithChannel = await request(undefined, guestWinnerChannel);
		assert.equal(guestWithChannel.status, 200);
		assert.equal(guestWithChannel.headers.get('cache-control'), 'private, max-age=60');
		assert.equal(guestWithChannel.headers.get('vary'), 'Authorization, channelId');
		const guestBody = await guestWithChannel.json() as typeof body;
		assert.deepEqual([guestBody.metadata.source, guestBody.data.id], ['automatic', guestBaseline.data.id]);

		pin(search, { video: top });
		resetFeaturedCacheForTests();
		const pinned = await (await request('owner')).json() as typeof body;
		assert.deepEqual([pinned.metadata.source, pinned.data.id], ['pin', top]);
	});

	it('starts the reads that only fill the kept list once everything inside has finished with the answer', async () => {
		const { env } = await site(60, () => ({ dateCreated: new Date().toISOString(), language: 'en' }));
		const { get } = env.videos;
		let reads = 0;
		env.videos.get = function (this: typeof env.videos, key: string) { reads++; return get.call(this, key); } as typeof get;
		const seen: number[] = [];
		const app = buildApp(router => {
			router.use('/api/discovery/featured', featuredCachePolicy);
			// Where the credits and the signing stand
			router.use('/api/*', async (_c, next) => {
				await next();
				seen.push(reads);
				await new Promise((resolve) => setTimeout(resolve, 30));
				seen.push(reads);
			});
			router.get('/api/discovery/featured', DiscoveryFeatured);
		}, null);
		const waiting: Promise<unknown>[] = [];
		const res = await app.request('/api/discovery/featured?surface=home&language=en', {}, env, { waitUntil: (work: Promise<unknown>) => void waiting.push(work), passThroughOnException() {}, props: {} } as never);
		assert.equal(res.status, 200);
		assert.equal(waiting.length, 2, 'the other candidates, and the choice for the edge');
		assert.equal(seen[1], seen[0], 'nothing more was read while the answer was still worked on');
		await Promise.all(waiting);
		assert.ok(reads > seen[1], 'and then the others were read');
	});

	it('skips a video whose thumbnail was measured sub-HD even when repair outcome was skipped (unknown video size)', async () => {
		const { env } = await site(2, () => ({ dateCreated: new Date().toISOString(), language: 'en' }));
		// Identify the current 6-hour guest rotation winner first so the test is invariant across rotation buckets.
		const baselineRes = await featuredApp().request('/api/discovery/featured?surface=home&language=en', {}, env);
		assert.equal(baselineRes.status, 200);
		const baseline = await baselineRes.json() as { data: { id: string }; metadata: { source: string } };
		const picked = baseline.data.id;
		const other = picked === 'v000' ? 'v001' : 'v000';
		const pickedVideo = env.videos.read(picked);
		await env.videos.put(picked, JSON.stringify({
			...pickedVideo,
			thumbnailCheck: { outcome: 'skipped', reason: 'video size unknown (not encoded yet)', thumbnail: { width: 640, height: 360 } },
		}));
		resetFeaturedCacheForTests();
		const res = await featuredApp().request('/api/discovery/featured?surface=home&language=en', {}, env);
		assert.equal(res.status, 200);
		const body = await res.json() as { data: { id: string }; metadata: { source: string } };
		assert.deepEqual([body.metadata.source, body.data.id], ['automatic', other]);

		// When the thumbnail changed mid-run, the old 640x360 measurement does not disqualify the new image.
		await env.videos.put(picked, JSON.stringify({
			...pickedVideo,
			thumbnailCheck: { outcome: 'skipped', reason: 'thumbnail changed while the job ran', thumbnail: { width: 640, height: 360 } },
		}));
		resetFeaturedCacheForTests();
		resetKeptFeaturedForTests();
		const resChanged = await featuredApp().request('/api/discovery/featured?surface=home&language=en', {}, env);
		const bodyChanged = await resChanged.json() as { data: { id: string }; metadata: { source: string } };
		assert.deepEqual([bodyChanged.metadata.source, bodyChanged.data.id], ['automatic', picked]);
	});

	it('a request with an invalid, expired, or empty Authorization header is never stored', async () => {
		const { env } = await site();
		const app = featuredApp();
		for (const headerValue of ['Bearer expired-or-invalid', '']) {
			const res = await app.request('/api/discovery/featured?surface=home&language=en', { headers: { Authorization: headerValue } }, env);
			assert.equal(res.status, 200, await res.clone().text());
			assert.equal(res.headers.get('cache-control'), 'private, no-store');
			assert.equal(res.headers.get('vary'), 'Authorization, channelId');
		}
	});

	it('answers guests with a cacheable featured video and its source', async () => {
		const { env } = await site();
		const app = featuredApp();
		const res = await app.request('/api/discovery/featured?surface=explore&language=ar', {}, env);
		assert.equal(res.status, 200, await res.clone().text());
		assert.equal(res.headers.get('cache-control'), 'private, max-age=60', 'a browser may keep a guest answer a minute; no shared cache');
		assert.equal(res.headers.get('vary'), 'Authorization, channelId');
		const body = (await res.json()) as any;
		assert.equal(body.metadata.surface, 'explore');
		assert.equal(body.metadata.source, 'automatic');
		assert.ok(body.data.id);
	});

	for (const surface of ['home', 'explore'] as const) {
		for (const language of ['en', 'ar'] as const) {
			it(`answers a signed-in viewer who watched the pinned video with the pin (${surface}, ${language})`, async () => {
				const { search, env } = await site();
				pin(search, { surface, video: 'v005', priority: 90 });
				await env.watch_history.put('u1:v005', JSON.stringify({ videoId: 'v005', percentageWatched: 98, completed: true, lastWatchedAt: new Date(Date.now() - 60_000).toISOString() }));
				resetFeaturedCacheForTests();
				const app = featuredApp('u1');
				const res = await app.request(`/api/discovery/featured?surface=${surface}&language=${language}`, {}, env);
				assert.equal(res.status, 200, await res.clone().text());
				const body = (await res.json()) as any;
				assert.deepEqual([body.metadata.source, body.data?.id], ['pin', 'v005']);
				assert.match(res.headers.get('cache-control') ?? '', /private/);
			});
		}
	}

	it('a signed-in answer is private', async () => {
		const { env } = await site();
		const app = featuredApp('u1');
		const res = await app.request('/api/discovery/featured', {}, env);
		assert.equal(res.status, 200);
		assert.match(res.headers.get('cache-control') ?? '', /private/);
		assert.equal(res.headers.get('vary'), 'Authorization, channelId');
	});

	it('a failed resolution is not cached and still varies by Authorization', async () => {
		const { env } = await site();
		env.profiles = {
			get() {
				throw new Error('profiles unavailable');
			},
		};
		resetFeaturedCacheForTests();
		const app = featuredApp('u1');
		const res = await app.request('/api/discovery/featured', {}, env);
		assert.equal(res.status, 200);
		assert.equal((await res.clone().json() as any).data, null);
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		assert.equal(res.headers.get('vary'), 'Authorization, channelId');
	});
});

describe('GET /internal/discovery/featured/preview', () => {
	beforeEach((t) => {
		t.mock.timers.enable({ apis: ['Date'], now: NOW });
	});

	const preview = async (env: any, surface: string) => {
		resetFeaturedCacheForTests();
		const res = await createDiscoveryInternalRouter().request(`/featured/preview?surface=${surface}`, {}, env);
		assert.equal(res.status, 200, await res.clone().text());
		return ((await res.json()) as any).result.cells as Array<{ viewer: string; language: string; mode: string; source: string; fallback: boolean; pinId: string | null; video: { id: string } | null }>;
	};

	it('a live pin on a surface left on Automatic is what every cell shows', async () => {
		const { search, env } = await site();
		const id = pin(search, { surface: 'explore', video: 'v006' });
		const cells = await preview(env, 'explore');
		assert.equal(cells.length, 4);
		for (const cell of cells) {
			assert.equal(cell.mode, 'automatic');
			assert.deepEqual([cell.source, cell.pinId, cell.video?.id, cell.fallback], ['pin', id, 'v006', false], `${cell.viewer} ${cell.language}`);
		}
	});

	it('fallback only in the cells the pins miss; none without pins', async () => {
		const { search, env } = await site();
		assert.ok((await preview(env, 'home')).every((c) => c.source !== 'pin' && c.fallback === false), 'no pins: the automatic pick, not a fallback');
		const id = pin(search, { surface: 'home', video: 'v007', audience: 'guests', language: 'ar' });
		const cells = await preview(env, 'home');
		const cell = (viewer: string, language: string) => cells.find((c) => c.viewer === viewer && c.language === language)!;
		assert.deepEqual([cell('guests', 'ar').source, cell('guests', 'ar').pinId, cell('guests', 'ar').fallback], ['pin', id, false]);
		for (const [viewer, language] of [['guests', 'en'], ['signed_in', 'en'], ['signed_in', 'ar']]) {
			assert.deepEqual([cell(viewer, language).source === 'pin', cell(viewer, language).fallback], [false, true], `${viewer} ${language}`);
		}
	});
});
