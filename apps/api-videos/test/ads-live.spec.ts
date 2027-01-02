/**
 * GET /api/ads, `features.ads` and `adsAllowed` (docs/features/ads.md) on the real migrations: who gets
 * an ad, where, and that nothing about the person is an input.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADS_MAX, NO_ADS, forgetFeatureSwitches, readAds, writeFeatureSwitch } from '@al-ummah/shared-types';
import { imagesOrigin } from '../src/lib/brand';
import { liveAds } from '../src/lib/ads/live';
import { openReportsStopped, videoAdsAllowed } from '../src/lib/ads/video';
import { hasEntitlingSubscription } from '../src/lib/billing/store';
import { computeFeatures, forgetFeatureCaches } from '../src/lib/features';
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { VideoFetch } from '../src/endpoints/video/videoFetch';
import worker from '../src/index';
import { MemoryBucket, videoFixture } from './helpers';
import { adId, storedAd } from './ads-support';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = new Date('2027-02-10T12:00:00.000Z');
const PAST = '2026-12-01T05:00:00.000Z';
const FUTURE = '2099-03-01T05:00:00.000Z';
const switchAds = async (env: object, enabled: boolean, expectedVersion = 0) => {
	await writeFeatureSwitch(env as never, { key: 'ads', enabled, expectedVersion, actorId: 'usr_a', currentStored: !enabled });
	forgetFeatureSwitches();
	forgetFeatureCaches();
};

function setup(over: Record<string, unknown> = {}) {
	const db = new SqliteD1() as unknown as D1Database;
	return { db, env: { SEARCH_DB: db, ENVIRONMENT: 'test', ...over } };
}

/** The Cache API of one place, with what was put in it. */
function fakeEdge() {
	const kept = new Map<string, { body: string; control: string | null }>();
	const keyOf = (k: unknown) => (typeof k === 'string' ? k : (k as Request).url);
	return {
		kept,
		default: {
			match: async (k: unknown) => (kept.has(keyOf(k)) ? new Response(kept.get(keyOf(k))!.body) : undefined),
			put: async (k: unknown, res: Response) => void kept.set(keyOf(k), { body: await res.text(), control: res.headers.get('cache-control') }),
			delete: async (k: unknown) => kept.delete(keyOf(k)),
		},
	};
}

const realCaches = (globalThis as { caches?: unknown }).caches;
beforeEach(() => {
	forgetFeatureSwitches();
	forgetFeatureCaches();
});
afterEach(() => {
	(globalThis as { caches?: unknown }).caches = realCaches;
	forgetFeatureSwitches();
	forgetFeatureCaches();
});

describe('the ads showing now', () => {
	const ids = async (db: D1Database, env: object, place: object = {}) => (await liveAds(env as never, { surface: 'home', platform: 'web', ...place } as never, NOW)).map((a) => Number(`0x${a.id.slice(-4)}`)).sort((a, b) => a - b);

	it('gives an ad in the shape that apps which are out read, and its video to the website alone', async () => {
		const { db, env } = setup();
		await storedAd(db, { n: 1, priority: 3, starts_at: PAST, ends_at: FUTURE, video_key: `/ads/${'a1'.repeat(16)}.mp4` });
		await storedAd(db, { n: 2, name: 'Dalw: daily remembrance', link_url: 'https://play.google.com/store/apps/details?id=com.dalw.wells', created_at: '2027-02-01T00:00:00.000Z' });
		const ad = {
			id: adId(1),
			sponsor: { name: 'dalw.example', kind: 'sponsor' },
			paidBy: null,
			headline: 'dalw.example',
			body: null,
			image: { url: `${imagesOrigin(env)}/ads/${adId(1).slice(4)}.jpg`, alt: 'dalw.example' },
			link: { url: 'https://www.dalw.example/wells', domain: 'dalw.example' },
			weight: 3,
			startsAt: PAST,
			endsAt: FUTURE,
		};
		const on = (platform: string) => liveAds(env as never, { surface: 'home', platform } as never, NOW);
		const [first, second] = await on('web');
		assert.deepEqual(first, { ...ad, video: `${imagesOrigin(env)}/ads/${'a1'.repeat(16)}.mp4` });
		assert.deepEqual([second!.sponsor.name, second!.link.domain, second!.startsAt, second!.endsAt], ['Dalw: daily remembrance', 'play.google.com', '2027-02-01T00:00:00.000Z', '2100-01-01T00:00:00.000Z']);
		for (const app of ['ios', 'android', 'macos']) assert.deepEqual((await on(app))[0], ad, app);
	});

	it('only what is on and in its dates, where it says', async () => {
		const { db, env } = setup();
		await storedAd(db, { n: 1 });
		await storedAd(db, { n: 2, enabled: 0 });
		await storedAd(db, { n: 3, starts_at: '2027-02-10T12:00:00.001Z' });
		await storedAd(db, { n: 4, ends_at: NOW.toISOString() });
		await storedAd(db, { n: 5, starts_at: NOW.toISOString() });
		await storedAd(db, { n: 6, on_watch: 0 });
		await storedAd(db, { n: 7, on_home: 0 });
		assert.deepEqual(await ids(db, env), [1, 5, 6]);
		assert.deepEqual(await ids(db, env, { surface: 'watch' }), [1, 5, 7]);
		for (const waiting of ['tv', 'desktop']) assert.deepEqual(await ids(db, env, { platform: waiting }), [], `${waiting} waits for its store's answer`);
	});

	it('at most ten, the highest priority first, and one that a client would refuse is left out', async () => {
		const { db, env } = setup();
		await storedAd(db, { n: 1, link_url: 'http://dalw.example/wells' });
		assert.deepEqual(await ids(db, env), []);
		await db.prepare('DELETE FROM ads').run();
		for (let n = 2; n <= ADS_MAX + 3; n++) await storedAd(db, { n, priority: n === 2 ? 1 : 2 });
		await storedAd(db, { n: 50, priority: 3 });
		const sent = await liveAds(env as never, { surface: 'home', platform: 'web' }, NOW);
		assert.equal(sent.length, ADS_MAX);
		assert.equal(sent[0]!.id, adId(50));
		assert.ok(!sent.some((ad) => ad.id === adId(2)));
	});
});

describe('GET /api/ads', () => {
	const ctx = () => {
		const waits: Promise<unknown>[] = [];
		return { ctx: { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {} } as unknown as ExecutionContext, settled: () => Promise.all(waits) };
	};
	const get = async (env: object, query = 'surface=home&platform=web&lang=en', headers: Record<string, string> = {}, version = '/v1') => {
		const { ctx: c, settled } = ctx();
		const res = await worker.fetch(new Request(`https://videos.api.example/api${version}/ads?${query}`, { headers }), env as never, c);
		await settled();
		return { status: res.status, cache: res.headers.get('cache-control'), body: (await res.json()) as Record<string, unknown> };
	};

	it('off is an empty list with 200, and turning it off does not wait for the copy at the edge', async () => {
		const edge = ((globalThis as { caches?: unknown }).caches = fakeEdge()) as ReturnType<typeof fakeEdge>;
		const { db, env } = setup();
		await storedAd(db, { n: 1 });
		assert.deepEqual(await get(env), { status: 200, cache: 'public, max-age=30', body: { ...NO_ADS } });
		await switchAds(env, true);
		const on = await get(env);
		assert.equal(readAds(on.body).length, 1);
		assert.equal(on.cache, 'public, max-age=30');
		const copies = [...edge.kept].filter(([key]) => key.includes('/ads/'));
		assert.equal(copies.length, 1);
		assert.equal(copies[0]![1].control, 'public, max-age=30');
		await db.prepare('DELETE FROM ads').run();
		assert.equal(readAds((await get(env)).body).length, 1, 'the copy answers for its 30 seconds');
		assert.equal(readAds((await get(env, 'surface=watch&platform=web&lang=en')).body).length, 0, 'another place is another copy');
		await switchAds(env, false, 1);
		assert.deepEqual((await get(env)).body, { ...NO_ADS });
	});

	it('each place and platform has its own copy, and the languages share one', async () => {
		const edge = ((globalThis as { caches?: unknown }).caches = fakeEdge()) as ReturnType<typeof fakeEdge>;
		const { db, env } = setup();
		await storedAd(db, { n: 1 });
		await switchAds(env, true);
		for (const query of ['surface=home&platform=web&lang=en', 'surface=home&platform=web&lang=ar', 'surface=home&platform=ios&lang=en', 'surface=watch&platform=web&lang=en']) assert.equal(readAds((await get(env, query)).body).length, 1, query);
		assert.equal([...edge.kept.keys()].filter((key) => key.includes('/ads/')).length, 3);
	});

	it('one address can ask often, not without end, whoever it says it is', async () => {
		const keys: string[] = [];
		let left = 2;
		const { env } = setup({ ADS_LIMITER: { limit: async ({ key }: { key: string }) => (keys.push(key), { success: left-- > 0 }) } });
		const ask = () => get(env, undefined, { 'CF-Connecting-IP': '203.0.113.42', Authorization: 'Bearer abc.def.ghi' });
		assert.deepEqual([(await ask()).status, (await ask()).status, (await ask()).status], [200, 200, 429]);
		assert.equal(new Set(keys).size, 1);
		assert.ok(keys[0]!.includes('203.0.113.42'));
	});

	it('the answer is the same whoever asks, and nobody is looked up', async () => {
		const { db, env } = setup({ Issuer: 'https://auth.example', ClientId: 'web' });
		await storedAd(db, { n: 1 });
		await switchAds(env, true);
		const realFetch = globalThis.fetch;
		let asked = 0;
		globalThis.fetch = (async () => {
			asked++;
			return new Response('{}');
		}) as typeof fetch;
		try {
			const plain = await get(env);
			const named = await get(env, 'surface=home&platform=web&lang=en&videoId=v1', { Authorization: 'Bearer abc.def.ghi', Cookie: 'session=x', channelId: 'ch_1' });
			assert.deepEqual(named, plain);
			assert.equal(readAds(plain.body).length, 1);
			assert.equal(asked, 0, 'the token is never checked');
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('a missing or unknown value is a 400', async () => {
		const { env } = setup();
		for (const query of ['', 'surface=home&platform=web', 'surface=shorts&platform=web&lang=en', 'surface=home&platform=iphone&lang=en', 'surface=home&platform=web&lang=fr']) assert.equal((await get(env, query)).status, 400, query);
	});

	it('a database that does not answer is no ads, and is not kept', async () => {
		const { db, env } = setup();
		await switchAds(env, true);
		await db.prepare('DROP TABLE ads').run();
		assert.deepEqual(await get(env), { status: 200, cache: 'no-store', body: { ...NO_ADS } });
	});
});

describe('features.ads', () => {
	const plan = (db: D1Database, user: string, status: string, until: string | null, provider = 'stripe') =>
		db
			.prepare(`INSERT INTO billing_subscriptions (id, user_id, tier_id, tier_name, provider, mode, provider_ref, status, access_until, entitlement_synced, created_at, updated_at) VALUES (?, ?, 'plus', 'Plus', ?, 'live', ?, ?, ?, 1, ?, ?)`)
			.bind(`sub_${user}`, user, provider, `ref_${user}`, status, until, PAST, PAST)
			.run();

	it('false while the switch is off, and false for paying members, on every channel too', async () => {
		const { db, env } = setup();
		const ads = async (userId: string | null, channelId?: string) => (await computeFeatures(env as never, { userId }, channelId)).ads;
		await plan(db, 'pays', 'active', null);
		await plan(db, 'retrying', 'past_due', FUTURE);
		await plan(db, 'canceled_but_paid', 'canceled', FUTURE);
		await plan(db, 'given', 'active', FUTURE, 'manual');
		await plan(db, 'over', 'canceled', '2020-01-01T00:00:00.000Z');
		await plan(db, 'ended', 'ended', null);
		for (const who of [null, 'free', 'pays']) assert.equal(await ads(who), false, `switch off: ${who}`);
		await switchAds(env, true);
		for (const who of [null, 'free', 'over', 'ended']) assert.equal(await ads(who), true, String(who));
		for (const who of ['pays', 'retrying', 'canceled_but_paid', 'given']) {
			assert.equal(await ads(who), false, who);
			assert.equal(await ads(who, 'ch_not_mine'), false, `${who}, with a channel`);
		}
	});

	it('a token that is not accepted is not someone signed out', async () => {
		const { env } = setup({ Issuer: 'https://auth.example', ClientId: 'web' });
		await switchAds(env, true);
		const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
		const ask = async (headers: Record<string, string>) => {
			const res = await worker.fetch(new Request('https://videos.api.example/api/v1/me/features', { headers }), env as never, ctx);
			return { ads: ((await res.json()) as { features: { ads: boolean } }).features.ads, cache: res.headers.get('cache-control'), etag: res.headers.get('etag') };
		};
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async () => {
			throw new Error('Auth is down');
		}) as typeof fetch;
		try {
			const out = await ask({});
			assert.deepEqual([out.ads, out.cache], [true, 'public, max-age=30']);
			const expired = await ask({ Authorization: 'Bearer abc.def.ghi' });
			assert.deepEqual([expired.ads, expired.cache], [false, 'private, no-store']);
			assert.notEqual(expired.etag, out.etag);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('false for a paid tier an admin gave, not for a free one or one that came by itself', async () => {
		const { db, env } = setup();
		await switchAds(env, true);
		const price = (tier: string, amount: number, active = 1) => db.prepare(`INSERT INTO billing_prices (id, tier_id, period, currency, amount, active, updated_at, updated_by) VALUES (?, ?, 'month', 'USD', ?, ?, ?, 'usr_a')`).bind(`p_${tier}`, tier, amount, active, PAST).run();
		const give = (user: string, tier: string, by = 'usr_a', source = 'admin') => db.prepare('INSERT INTO creator_tier_assignments (user_id, tier_id, source, assigned_by, assigned_at) VALUES (?, ?, ?, ?, ?)').bind(user, tier, source, by, PAST).run();
		await price('unlimited', 900);
		await price('creator', 500, 0);
		await give('sold', 'unlimited');
		await give('no_longer_sold', 'creator');
		await give('free', 'member');
		await give('staff', 'unlimited', 'system:super-admin');
		await give('plan_over', 'unlimited', 'system:billing', 'subscription');
		for (const [who, sees] of [['sold', false], ['no_longer_sold', true], ['free', true], ['staff', true], ['plan_over', true]] as const) {
			assert.equal((await computeFeatures(env as never, { userId: who })).ads, sees, who);
		}
	});

	it('a plan that can’t be read counts as a paying member', async () => {
		const { db, env } = setup();
		await switchAds(env, true);
		await db.prepare('ALTER TABLE billing_subscriptions RENAME TO gone').run();
		assert.equal((await computeFeatures(env as never, { userId: 'someone' })).ads, false);
	});

	it('reads one person through the index', async () => {
		const { db } = setup();
		const trace = ((db as unknown as SqliteD1).trace = []) as Array<{ sql: string; params: unknown[] }>;
		assert.equal(await hasEntitlingSubscription(db, 'x'), false);
		const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${trace[0]!.sql}`).bind(...trace[0]!.params).all<{ detail: string }>()).results.map((r) => r.detail).join(' | ');
		assert.match(plan, /SEARCH billing_subscriptions USING INDEX idx_billing_subscriptions_user/);
	});
});

describe('adsAllowed on a video', () => {
	const VIDEO = { id: 'v1', channelId: 'ch1', isPublic: true, uploadStatus: 'ready', category: 'islamic_history', duration: 900, width: 1920, height: 1080 };
	const report = (db: D1Database, id = 'v1') => db.prepare('INSERT INTO open_report_videos (video_id) VALUES (?)').bind(id).run();
	const ran = (db: D1Database, minutesAgo: number) => db.prepare('INSERT INTO open_report_sync (id, last_run_at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET last_run_at = excluded.last_run_at').bind(Date.now() - minutesAgo * 60_000).run();
	/** The videos site with a copy of open reports that was just compared */
	const site = async (over: Record<string, unknown> = {}) => {
		const made = setup(over);
		await ran(made.db, 1);
		return made;
	};

	it('asks nobody while the switch is off, or for a video that may not have one', async () => {
		const { db, env: e } = await site();
		assert.equal(await videoAdsAllowed(e, VIDEO), false);
		await switchAds(e, true);
		const trace = ((db as unknown as SqliteD1).trace = []) as Array<{ sql: string; params: unknown[] }>;
		const asked = () => trace.filter((q) => q.sql.includes('open_report_videos'));
		const never = [
			{ category: 'quran_recitation' }, { category: 'quran_tafsir' }, { category: 'khutbah' }, { category: undefined }, { category: 'made_by_an_admin' }, { isPublic: false }, { isPublic: false, isUnlisted: true }, { isLive: true },
			{ madeForKids: true }, { ageRestricted: true }, { uploadStatus: 'processing' }, { format: 'short' }, { duration: 40, width: 1080, height: 1920 },
			// Not known yet whether it is a Short
			{ duration: 40, width: undefined, height: undefined }, { duration: undefined, width: undefined, height: undefined },
		];
		for (const change of never) assert.equal(await videoAdsAllowed(e, { ...VIDEO, ...change } as never), false, JSON.stringify(change));
		assert.deepEqual(asked(), []);
		assert.equal(await videoAdsAllowed(e, VIDEO), true);
		assert.equal(asked().length, 1);
		const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${asked()[0]!.sql}`).bind('v1', 'ch1').all<{ detail: string }>()).results.map((r) => r.detail).join(' | ');
		assert.doesNotMatch(plan, /SCAN (ad_exclusions|open_report_videos|open_report_sync)/);
	});

	it('not beside a video or a channel an admin turned off', async () => {
		const { db, env: e } = await site();
		await switchAds(e, true);
		const off = (type: string, id: string) => db.prepare(`INSERT INTO ad_exclusions (entity_type, entity_id, created_by, created_at) VALUES (?, ?, 'usr_a', ?)`).bind(type, id, PAST).run();
		await off('video', 'ch1');
		await off('channel', 'v1');
		assert.equal(await videoAdsAllowed(e, VIDEO), true, 'the kind is part of the key');
		await off('channel', 'ch1');
		assert.equal(await videoAdsAllowed(e, VIDEO), false);
		assert.equal(await videoAdsAllowed(e, { ...VIDEO, channelId: 'ch2' }), true);
		await off('video', 'v1');
		assert.equal(await videoAdsAllowed(e, { ...VIDEO, channelId: 'ch2' }), false);
	});

	it('not while a report is open, and not when the database can\'t say', async () => {
		const { db, env: e } = await site();
		await switchAds(e, true);
		await report(db, 'ch1');
		assert.equal(await videoAdsAllowed(e, VIDEO), true, 'another video\'s report');
		await report(db);
		assert.equal(await videoAdsAllowed(e, VIDEO), false);
		await db.prepare('DROP TABLE open_report_videos').run();
		assert.equal(await videoAdsAllowed(e, VIDEO), false);
		assert.equal(await videoAdsAllowed({ ...e, SEARCH_DB: undefined }, VIDEO), false);
	});

	it('is on the video as viewers read it, not in the editor, and a failure never fails the video', async () => {
		const video = videoFixture({ ...VIDEO, userId: 'owner' });
		const { db, env: e } = await site({ videos: new MemoryBucket({ v1: video }), channels: new MemoryBucket({ ch1: { id: 'ch1', userId: 'owner', name: 'A' } }), profiles: new MemoryBucket(), global_settings: new MemoryBucket() });
		const app = new Hono();
		fromHono(app).get('/api/videos/:id', VideoFetch);
		const read = async (query = '') => {
			const res = await app.request(`/api/videos/v1${query}`, {}, e as never);
			assert.equal(res.status, 200);
			return ((await res.json()) as { adsAllowed?: boolean }).adsAllowed;
		};
		assert.equal(await read(), false);
		await switchAds(e, true);
		assert.equal(await read(), true);
		assert.equal(await read('?for=edit'), undefined);
		await report(db);
		assert.equal(await read(), false);
		await db.prepare('DROP TABLE open_report_videos').run();
		assert.equal(await read(), false);
	});

	it('none while the copy of open reports can\'t be believed: before the first run, and 20 minutes after the last', async () => {
		const { db, env: e } = setup();
		await switchAds(e, true);
		assert.equal(await videoAdsAllowed(e, VIDEO), false);
		await ran(db, 19);
		assert.equal(await videoAdsAllowed(e, VIDEO), true);
		await ran(db, 21);
		assert.equal(await videoAdsAllowed(e, VIDEO), false);
	});

	it('a run that stopped is said; a new environment without ads is not', async () => {
		const { db, env: e } = setup();
		assert.equal(await openReportsStopped(e), null);
		await switchAds(e, true);
		assert.match((await openReportsStopped(e))!, /no run was ever complete/);
		await ran(db, 19);
		assert.equal(await openReportsStopped(e), null);
		await ran(db, 21);
		assert.match((await openReportsStopped(e))!, /^No run since 20/);
		await switchAds(e, false, 1);
		assert.match((await openReportsStopped(e))!, /^No run since 20/, 'also while ads are off');
	});

	it('the hourly schedule puts a stopped run on the Errors page', async () => {
		const { db, env: e } = setup({ ERRORS_INGEST_URL: 'https://errors.test/ingest', INTERNAL_API_KEY: 'k' });
		await ran(db, 21);
		const real = globalThis.fetch;
		const sent: string[] = [];
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
			sent.push(String(init?.body ?? ''));
			return new Response('{}');
		}) as typeof fetch;
		const pending: Promise<unknown>[] = [];
		try {
			await (worker.scheduled as (c: unknown, e: unknown, x: unknown) => Promise<void>)({ cron: '47 * * * *', scheduledTime: Date.now() }, e, { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} });
			for (let n = 0; n < pending.length; n++) await pending[n]!.catch(() => undefined);
		} finally {
			globalThis.fetch = real;
		}
		assert.ok(sent.some((body) => body.includes('cron:ads-open-reports') && body.includes('No run since')), `${sent.length} sent`);
	});
});
