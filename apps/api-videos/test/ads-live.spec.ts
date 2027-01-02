/**
 * GET /api/ads, `features.ads` and `adsAllowed` (wiki AUN-ADS §2, §5; docs/features/ads.md) on the real migrations: who gets
 * an ad, where, and that nothing about the person is an input.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADS_MAX, NO_ADS, forgetFeatureSwitches, readAds, writeFeatureSwitch } from '@al-ummah/shared-types';
import { imagesOrigin } from '../src/lib/brand';
import { liveAds } from '../src/lib/ads/live';
import { REPORT_CACHE_SECONDS, REPORT_UNKNOWN_SECONDS, videoAdsAllowed } from '../src/lib/ads/video';
import { hasEntitlingSubscription } from '../src/lib/billing/store';
import { computeFeatures, forgetFeatureCaches } from '../src/lib/features';
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { VideoFetch } from '../src/endpoints/video/videoFetch';
import worker from '../src/index';
import { MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = new Date('2027-02-10T12:00:00.000Z');
const PAST = '2026-12-01T05:00:00.000Z';
const FUTURE = '2099-03-01T05:00:00.000Z';
const hex = (n: number) => n.toString(16).padStart(32, '0');

interface Ad {
	n: number;
	status?: string;
	startsAt?: string;
	endsAt?: string;
	surfaces?: string[];
	platforms?: string[];
	languages?: string[];
	link?: string;
	paidBy?: string | null;
	deleted?: boolean;
	sponsorRefused?: boolean;
	sponsorDeleted?: boolean;
	weight?: number;
}

/** A campaign whose approved version is 1, and a newer version 2 that nobody approved. */
async function campaign(db: D1Database, ad: Ad) {
	const { n, status = 'approved', startsAt = PAST, endsAt = FUTURE, languages = ['en', 'ar'] } = ad;
	const sql = (text: string, ...args: unknown[]) => db.prepare(text).bind(...args).run();
	await sql(`INSERT INTO ad_sponsors (id, name_en, name_ar, website, kind, created_by, created_at, updated_at, refused_at, deleted_at) VALUES (?, 'Now called otherwise', 'x', 'https://dalw.example', 'sponsor', 'usr_a', ?, ?, ?, ?)`, `ads_${n}`, PAST, PAST, ad.sponsorRefused ? PAST : null, ad.sponsorDeleted ? PAST : null);
	for (const revision of [1, 2]) {
		await sql(
			`INSERT INTO ad_campaign_revisions (campaign_id, revision, sponsor_id, sponsor_name_en, sponsor_name_ar, sponsor_kind, sponsor_website, paid_by_en, paid_by_ar, link_url, image_key, surfaces, platforms, languages, starts_at, ends_at, weight, created_by, created_at)
			 VALUES (?, ?, ?, 'Dalw Water Trust', 'مؤسسة دلو للمياه', 'sponsor', 'https://dalw.example', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'usr_a', ?)`,
			`adk_${n}`, revision, `ads_${n}`, ad.paidBy ?? null, ad.paidBy ?? null, ad.link ?? 'https://www.dalw.example/wells', `/ads/${hex(n)}.jpg`,
			JSON.stringify(ad.surfaces ?? ['home', 'watch']), JSON.stringify(ad.platforms ?? ['web', 'ios']), JSON.stringify(languages), startsAt, endsAt, ad.weight ?? 2, PAST,
		);
		for (const [i, language] of languages.entries()) {
			await sql(`INSERT INTO ad_creatives (id, campaign_id, revision, language, headline, body, alt, created_at) VALUES (?, ?, ?, ?, ?, NULL, 'A stone well', ?)`, `adc_${hex(n * 100 + revision * 10 + i)}`, `adk_${n}`, revision, language, `${language} ${n} version ${revision}`, PAST);
		}
	}
	await sql(
		`INSERT INTO ad_campaigns (id, sponsor_id, name, status, revision, approved_revision, starts_at, ends_at, stopped_at, stop_reason, created_by, created_at, updated_at, deleted_at) VALUES (?, ?, 'For us', ?, 2, ?, ?, ?, ?, ?, 'usr_a', ?, ?, ?)`,
		`adk_${n}`, `ads_${n}`, status, status === 'draft' ? null : 1, startsAt, endsAt, status === 'stopped' ? PAST : null, status === 'stopped' ? 'asked' : null, PAST, PAST, ad.deleted ? PAST : null,
	);
}

const platform = (db: D1Database, name: string, enabled = 1) =>
	db.prepare('INSERT INTO ad_platforms (platform, enabled, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (platform) DO UPDATE SET enabled = excluded.enabled').bind(name, enabled, 'usr_a', PAST).run();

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
	const ids = async (db: D1Database, env: object, place: object = {}) => (await liveAds(env as never, { surface: 'home', platform: 'web', lang: 'en', ...place } as never, NOW)).map((a) => a.headline).sort();

	it('gives the approved version as it was approved, and nothing of ours', async () => {
		const { db, env } = setup();
		await platform(db, 'web');
		await campaign(db, { n: 1, paidBy: 'Someone else' });
		const [ad] = await liveAds(env as never, { surface: 'home', platform: 'web', lang: 'ar' }, NOW);
		assert.deepEqual(ad, {
			id: `adc_${hex(111)}`,
			sponsor: { name: 'مؤسسة دلو للمياه', kind: 'sponsor' },
			paidBy: 'Someone else',
			headline: 'ar 1 version 1',
			body: null,
			image: { url: `${imagesOrigin(env)}/ads/${hex(1)}.jpg`, alt: 'A stone well' },
			link: { url: 'https://www.dalw.example/wells', domain: 'dalw.example' },
			weight: 2,
			startsAt: PAST,
			endsAt: FUTURE,
		});
	});

	it('only what is approved, in its dates, not deleted, and of a sponsor we did not refuse', async () => {
		const { db, env } = setup();
		await platform(db, 'web');
		await campaign(db, { n: 1 });
		await campaign(db, { n: 2, status: 'draft' });
		await campaign(db, { n: 3, status: 'stopped' });
		await campaign(db, { n: 4, startsAt: '2027-02-10T12:00:00.001Z' });
		await campaign(db, { n: 5, endsAt: NOW.toISOString() });
		await campaign(db, { n: 6, deleted: true });
		await campaign(db, { n: 7, sponsorRefused: true });
		await campaign(db, { n: 8, startsAt: NOW.toISOString() });
		await campaign(db, { n: 9, sponsorDeleted: true });
		assert.deepEqual(await ids(db, env), ['en 1 version 1', 'en 8 version 1']);
	});

	it('only where the campaign says, in a language it has, on a platform that is on', async () => {
		const { db, env } = setup();
		await campaign(db, { n: 1 });
		await campaign(db, { n: 2, surfaces: ['watch'] });
		await campaign(db, { n: 3, platforms: ['ios', 'tv', 'desktop'] });
		await campaign(db, { n: 4, languages: ['ar'] });
		assert.deepEqual(await ids(db, env), [], 'every platform is off until an admin turns it on');
		await platform(db, 'web');
		assert.deepEqual(await ids(db, env), ['en 1 version 1']);
		assert.deepEqual(await ids(db, env, { surface: 'watch' }), ['en 1 version 1', 'en 2 version 1']);
		assert.deepEqual(await ids(db, env, { lang: 'ar' }), ['ar 1 version 1', 'ar 4 version 1']);
		assert.deepEqual(await ids(db, env, { platform: 'ios' }), []);
		await platform(db, 'ios');
		assert.deepEqual(await ids(db, env, { platform: 'ios' }), ['en 1 version 1', 'en 3 version 1']);
		await platform(db, 'web', 0);
		assert.deepEqual(await ids(db, env), []);
		for (const waiting of ['tv', 'desktop']) {
			await platform(db, waiting);
			assert.deepEqual(await ids(db, env, { platform: waiting }), [], `${waiting} waits for its store's answer`);
		}
	});

	it('at most ten, and one that a client would refuse is left out', async () => {
		const { db, env } = setup();
		await platform(db, 'web');
		await campaign(db, { n: 1, link: 'http://dalw.example/wells' });
		assert.deepEqual(await ids(db, env), []);
		for (let n = 2; n <= ADS_MAX + 3; n++) await campaign(db, { n });
		const many = await ids(db, env);
		assert.ok(many.length >= ADS_MAX - 1 && many.length <= ADS_MAX);
	});

	it('with more live than fit, a heavier one is sent more often', async () => {
		const { db, env } = setup();
		await platform(db, 'web');
		// 30 of each weight for 10 places: by weight alone, about 1.7, 3.3 and 5 of them
		for (let n = 1; n <= 90; n++) await campaign(db, { n, weight: (n % 3) + 1 });
		const sent = { 1: 0, 2: 0, 3: 0 };
		for (let i = 0; i < 120; i++) for (const ad of await liveAds(env as never, { surface: 'home', platform: 'web', lang: 'en' }, NOW)) sent[ad.weight]++;
		const share = (w: 1 | 2 | 3) => sent[w] / (120 * ADS_MAX);
		assert.ok(share(1) < 0.24 && share(2) > 0.25 && share(2) < 0.42 && share(3) > 0.41, JSON.stringify(sent));
	});

	it('finds them through the index of live campaigns', async () => {
		const { db, env } = setup();
		const trace = ((db as unknown as SqliteD1).trace = []) as Array<{ sql: string; params: unknown[] }>;
		await liveAds(env as never, { surface: 'home', platform: 'web', lang: 'en' }, NOW);
		const { sql, params } = trace[0]!;
		const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>()).results.map((r) => r.detail);
		assert.ok(plan.some((d) => d.includes('idx_ad_campaigns_live')), plan.join(' | '));
		assert.ok(!plan.some((d) => /^SCAN (c|r|a|s)\b/.test(d)), plan.join(' | '));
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
		await platform(db, 'web');
		await campaign(db, { n: 1 });
		assert.deepEqual(await get(env), { status: 200, cache: 'public, max-age=30', body: { ...NO_ADS } });
		await switchAds(env, true);
		const on = await get(env);
		assert.equal(readAds(on.body).length, 1);
		assert.equal(on.cache, 'public, max-age=30');
		const copies = [...edge.kept].filter(([key]) => key.includes('/ads/'));
		assert.equal(copies.length, 1);
		assert.equal(copies[0]![1].control, 'public, max-age=30');
		await db.prepare('DELETE FROM ad_platforms').run();
		assert.equal(readAds((await get(env)).body).length, 1, 'the copy answers for its 30 seconds');
		assert.equal(readAds((await get(env, 'surface=watch&platform=web&lang=en')).body).length, 0, 'another place is another copy');
		await switchAds(env, false, 1);
		assert.deepEqual((await get(env)).body, { ...NO_ADS });
	});

	it('each language and platform has its own copy', async () => {
		(globalThis as { caches?: unknown }).caches = fakeEdge();
		const { db, env } = setup();
		await platform(db, 'web');
		await campaign(db, { n: 1 });
		await switchAds(env, true);
		const headlines = async (query: string) => readAds((await get(env, query)).body).map((ad) => ad.headline);
		assert.deepEqual(await headlines('surface=home&platform=web&lang=en'), ['en 1 version 1']);
		assert.deepEqual(await headlines('surface=home&platform=web&lang=ar'), ['ar 1 version 1']);
		assert.deepEqual(await headlines('surface=home&platform=ios&lang=en'), [], 'iOS is off');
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
		await platform(db, 'web');
		await campaign(db, { n: 1 });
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
		await db.prepare('DROP TABLE ad_platforms').run();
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
	const requestUrl = 'https://videos.api.example/api/videos/v1';
	const admin = (open: unknown, status = 200) => {
		const calls: string[] = [];
		const fetchImpl = (async (url: string, init: RequestInit) => {
			calls.push(url);
			assert.equal(new Headers(init.headers).get('X-API-Key'), 'k');
			return Response.json({ success: true, result: { open } }, { status });
		}) as unknown as typeof fetch;
		return { calls, fetchImpl };
	};
	const env = { ADMIN_API_URL: 'https://admin.example/', INTERNAL_API_KEY: 'k' };

	it('asks nobody while the switch is off, or for a video that may not have one', async () => {
		const { env: e } = setup(env);
		const { calls, fetchImpl } = admin(false);
		assert.equal(await videoAdsAllowed(e, VIDEO, { requestUrl, fetchImpl }), false);
		await switchAds(e, true);
		const never = [
			{ category: 'quran_recitation' }, { category: 'quran_tafsir' }, { category: 'khutbah' }, { category: undefined }, { category: 'made_by_an_admin' }, { isPublic: false }, { isPublic: false, isUnlisted: true }, { isLive: true },
			{ madeForKids: true }, { ageRestricted: true }, { uploadStatus: 'processing' }, { format: 'short' }, { duration: 40, width: 1080, height: 1920 },
			// Not known yet whether it is a Short
			{ duration: 40, width: undefined, height: undefined }, { duration: undefined, width: undefined, height: undefined },
		];
		for (const change of never) assert.equal(await videoAdsAllowed(e, { ...VIDEO, ...change } as never, { requestUrl, fetchImpl }), false, JSON.stringify(change));
		assert.deepEqual(calls, []);
		assert.equal(await videoAdsAllowed(e, VIDEO, { requestUrl, fetchImpl }), true);
		assert.deepEqual(calls, ['https://admin.example/internal/video-reports/v1']);
	});

	it('not beside a video or a channel an admin turned off', async () => {
		const { db, env: e } = setup(env);
		await switchAds(e, true);
		const { fetchImpl } = admin(false);
		const off = (type: string, id: string) => db.prepare(`INSERT INTO ad_exclusions (entity_type, entity_id, reason, created_by, created_at) VALUES (?, ?, 'asked', 'usr_a', ?)`).bind(type, id, PAST).run();
		await off('video', 'ch1');
		await off('channel', 'v1');
		assert.equal(await videoAdsAllowed(e, VIDEO, { requestUrl, fetchImpl }), true, 'the kind is part of the key');
		await off('channel', 'ch1');
		assert.equal(await videoAdsAllowed(e, VIDEO, { requestUrl, fetchImpl }), false);
		assert.equal(await videoAdsAllowed(e, { ...VIDEO, channelId: 'ch2' }, { requestUrl, fetchImpl }), true);
		await off('video', 'v1');
		assert.equal(await videoAdsAllowed(e, { ...VIDEO, channelId: 'ch2' }, { requestUrl, fetchImpl }), false);
	});

	it('not while a report is open, and not when nobody can say', async () => {
		const { env: e } = setup(env);
		await switchAds(e, true);
		const ask = (fetchImpl: typeof fetch, over = {}) => videoAdsAllowed({ ...e, ...over }, VIDEO, { requestUrl, fetchImpl });
		assert.equal(await ask(admin(true).fetchImpl), false);
		assert.equal(await ask(admin('no').fetchImpl), false);
		assert.equal(await ask(admin(false, 500).fetchImpl), false);
		assert.equal(await ask((async () => { throw new Error('down'); }) as never), false);
		assert.equal(await ask(admin(false).fetchImpl, { ADMIN_API_URL: '' }), false);
		assert.equal(await ask(admin(false).fetchImpl), true);
	});

	it('doesn\'t let the video wait for a slow answer', async () => {
		const { env: e } = setup(env);
		await switchAds(e, true);
		const never = ((_url: string, init: RequestInit) => new Promise((_, refuse) => init.signal!.addEventListener('abort', () => refuse(init.signal!.reason)))) as unknown as typeof fetch;
		// An unanswered signal alone doesn't keep the test alive
		const alive = setInterval(() => {}, 50);
		const started = performance.now();
		assert.equal(await videoAdsAllowed(e, VIDEO, { requestUrl, fetchImpl: never }), false);
		clearInterval(alive);
		assert.ok(performance.now() - started < 1000);
	});

	it('keeps an answer for a minute, and a failure for some seconds', async () => {
		const edge = ((globalThis as { caches?: unknown }).caches = fakeEdge()) as ReturnType<typeof fakeEdge>;
		const { env: e } = setup(env);
		await switchAds(e, true);
		const waits: Promise<unknown>[] = [];
		const opts = { requestUrl, waitUntil: (p: Promise<unknown>) => void waits.push(p) };
		const down = { calls: 0, fetchImpl: (async () => { down.calls++; throw new Error('down'); }) as unknown as typeof fetch };
		for (let i = 0; i < 3; i++) {
			assert.equal(await videoAdsAllowed(e, VIDEO, { ...opts, fetchImpl: down.fetchImpl }), false);
			await Promise.all(waits);
		}
		assert.equal(down.calls, 1);
		assert.equal([...edge.kept.values()][0]!.control, `public, max-age=${REPORT_UNKNOWN_SECONDS}`);
		edge.kept.clear();
		const ok = admin(false);
		for (let i = 0; i < 3; i++) {
			assert.equal(await videoAdsAllowed(e, VIDEO, { ...opts, fetchImpl: ok.fetchImpl }), true);
			await Promise.all(waits);
		}
		assert.equal(ok.calls.length, 1);
		assert.equal([...edge.kept.values()][0]!.control, `public, max-age=${REPORT_CACHE_SECONDS}`);
	});

	it('is on the video as viewers read it, not in the editor, and a failure never fails the video', async () => {
		const video = videoFixture({ ...VIDEO, userId: 'owner' });
		const { env: e } = setup({ ...env, videos: new MemoryBucket({ v1: video }), channels: new MemoryBucket({ ch1: { id: 'ch1', userId: 'owner', name: 'A' } }), profiles: new MemoryBucket(), global_settings: new MemoryBucket() });
		const app = new Hono();
		fromHono(app).get('/api/videos/:id', VideoFetch);
		const read = async (query = '') => {
			const res = await app.request(`/api/videos/v1${query}`, {}, e as never);
			assert.equal(res.status, 200);
			return ((await res.json()) as { adsAllowed?: boolean }).adsAllowed;
		};
		const realFetch = globalThis.fetch;
		let open: boolean | null = false;
		globalThis.fetch = (async () => {
			if (open === null) throw new Error('down');
			return Response.json({ success: true, result: { open } });
		}) as typeof fetch;
		try {
			assert.equal(await read(), false);
			await switchAds(e, true);
			assert.equal(await read(), true);
			assert.equal(await read('?for=edit'), undefined);
			open = true;
			assert.equal(await read(), false);
			open = null;
			assert.equal(await read(), false);
		} finally {
			globalThis.fetch = realFetch;
		}
	});
});
