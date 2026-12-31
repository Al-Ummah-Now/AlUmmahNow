/**
 * Two brands in one isolate (wiki AUN-TENANTS 3.2): one is read, then the other, then the first again,
 * so a value kept in memory, at the edge or in storage for one brand would show up at the other.
 * The second brand is made up and exists in tests only.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { resetVideoCategories, writeFeatureSwitch } from '@al-ummah/shared-types';
import { registerTestTenant } from '@al-ummah/tenancy';
import { currentTenantId, runWithTenant, withTenancy } from '@al-ummah/tenancy/worker';
import { testTenant } from '../../../packages/tenancy/test/fixture.ts';
import { cachedBan, deleteBan, writeBan } from '../src/lib/admin/bans';
import { handleListCategories } from '../src/lib/categories';
import { readPrayerAdminSettings } from '../src/lib/prayer/settings';
import { dailySalt } from '../src/lib/ranking/viewer';
import { siteCanonicalIndex } from '../src/lib/sites/canonical';
import { isTokenRevoked } from '../src/lib/token-revocation';
import { loadMobileAppsSettings, resetAttestationSettings } from '../src/lib/attestation/service';
import { MemoryBucket, MemoryQueue } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const HOME = 'videos.api.alummahnow.net';
const OTHER = 'api.testbrand.test';
const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined };

class MemoryCache {
	readonly stored = new Map<string, Response>();
	private key = (request: RequestInfo | URL) => (request instanceof Request ? request.url : String(request));
	async match(request: RequestInfo | URL) { return this.stored.get(this.key(request))?.clone(); }
	async put(request: RequestInfo | URL, response: Response) { this.stored.set(this.key(request), response); }
	async delete(request: RequestInfo | URL) { return this.stored.delete(this.key(request)); }
}

/** A Worker of one read: what each brand's host gets, asked home, other, home. */
async function eachBrand<T>(env: object, read: (env: any) => Promise<T>): Promise<{ home: T; other: T }> {
	const worker = withTenancy({ fetch: async (_request: Request, view: unknown) => Response.json(await read(view)) });
	const ask = async (host: string) => {
		const res = await (worker.fetch as (r: Request, e: unknown, c: unknown) => Promise<Response>)(new Request(`https://${host}/`), env, ctx);
		return (await res.json()) as T;
	};
	const home = await ask(HOME);
	const other = await ask(OTHER);
	assert.deepEqual(await ask(HOME), home, 'the first brand again');
	return { home, other };
}

describe('two brands in one isolate', () => {
	let remove = () => {};
	const realCaches = (globalThis as { caches?: unknown }).caches;
	let edge: MemoryCache;
	before(() => { remove = registerTestTenant(testTenant()); });
	after(() => {
		remove();
		(globalThis as { caches?: unknown }).caches = realCaches;
	});
	beforeEach(() => {
		edge = new MemoryCache();
		(globalThis as { caches?: unknown }).caches = { default: edge };
	});

	it('D1 rows: a ban on one brand is not a ban on the other', async () => {
		const env = { SEARCH_DB: new SqliteD1(), SEARCH_DB__TESTBRAND: new SqliteD1() };
		await writeBan(env.SEARCH_DB as never, { userId: 'usr_1', reason: 'spam', bannedBy: 'usr_admin', bannedAt: '2026-12-01T00:00:00Z' } as never);
		const seen = await eachBrand(env, async (view) => ({ ban: await cachedBan(view.SEARCH_DB, 'usr_1') }));
		assert.equal(seen.home.ban?.reason, 'spam');
		assert.equal(seen.other.ban, null);

		// Lifted at home: the other brand's own ban stays
		await eachBrand(env, async (view) => {
			if (currentTenantId() === 'testbrand') await writeBan(view.SEARCH_DB, { userId: 'usr_2', reason: 'other', bannedBy: 'usr_admin', bannedAt: '2026-12-01T00:00:00Z' } as never);
			else await deleteBan(view.SEARCH_DB, 'usr_2');
			return {};
		});
		assert.equal(env.SEARCH_DB.count('videos_bans'), 1);
		assert.equal(env.SEARCH_DB__TESTBRAND.count('videos_bans'), 1);
	});

	it('the category list: memory and edge cache', async () => {
		resetVideoCategories();
		runWithTenant('testbrand', resetVideoCategories);
		const env = { SEARCH_DB: new SqliteD1(), SEARCH_DB__TESTBRAND: new SqliteD1() };
		await env.SEARCH_DB__TESTBRAND.prepare("UPDATE video_categories SET label_en = 'Only here'").bind().run();
		const list = async (view: unknown) => {
			const res = await handleListCategories({ env: view } as never);
			return (JSON.stringify(await res.json()).match(/Only here/g) ?? []).length;
		};
		const fresh = await eachBrand(env, list);
		assert.equal(fresh.home, 0);
		assert.ok(fresh.other > 0);
		assert.equal(edge.stored.size, 2, 'an edge entry per brand');
		// From the edge alone
		assert.deepEqual(await eachBrand({}, list), fresh);
	});

	it('categories hidden from viewers at one brand stay at the other, past memory and edge', async () => {
		const env = { SEARCH_DB: new SqliteD1(), SEARCH_DB__TESTBRAND: new SqliteD1() };
		await writeFeatureSwitch({ SEARCH_DB: env.SEARCH_DB__TESTBRAND } as never, { key: 'videoCategories', enabled: false, expectedVersion: 0, actorId: 'usr_admin1', currentStored: true });
		const list = async (view: unknown) => {
			const res = await handleListCategories({ env: view, req: { query: () => 'all' } } as never);
			return ((await res.json()) as { result: { hidden: boolean } }).result.hidden;
		};
		assert.deepEqual(await eachBrand(env, list), { home: false, other: true });
	});

	it('R2 documents: settings and the site index', async () => {
		const env = {
			global_settings: new MemoryBucket({ 'settings/prayer.json': { version: 3, countryMethods: { EG: 5 } } }),
			global_settings__TESTBRAND: new MemoryBucket({ 'settings/prayer.json': { version: 9, countryMethods: {} } }),
			channel_tabs: new MemoryBucket({ 'site-canonicals.json': { version: 1, channels: { ch_1: { host: 'a.example', kind: 'custom', locales: ['en'] } } } }),
			channel_tabs__TESTBRAND: new MemoryBucket(),
		};
		const seen = await eachBrand(env, async (view) => ({
			prayer: (await readPrayerAdminSettings(view)).version,
			sites: Object.keys((await siteCanonicalIndex(view)).channels),
		}));
		assert.deepEqual(seen, { home: { prayer: 3, sites: ['ch_1'] }, other: { prayer: 9, sites: [] } });
	});

	it('app attestation settings: each brand reads its own admin', async () => {
		resetAttestationSettings();
		runWithTenant('testbrand', resetAttestationSettings);
		const reads: string[] = [];
		const env = { ADMIN_API_URL: 'https://admin.api.alummahnow.net', ADMIN_API_URL__TESTBRAND: 'https://admin-api.testbrand.test' };
		await eachBrand(env, async (view) => {
			await loadMobileAppsSettings(view, (async (url: string) => { reads.push(new URL(url).host); return Response.json({ settings: null }); }) as never);
			return {};
		});
		assert.deepEqual(reads, ['admin.api.alummahnow.net', 'admin-api.testbrand.test'], 'one read each; the first brand\'s again from its own memory');
	});

	it('the day\'s viewer salt: a visitor can\'t be matched across brands', async () => {
		const env = { SEARCH_DB: new SqliteD1(), SEARCH_DB__TESTBRAND: new SqliteD1() };
		const seen = await eachBrand(env, (view) => dailySalt(view.SEARCH_DB));
		assert.notEqual(seen.home, seen.other);
	});

	it('revoked sign-ins: shared storage, as Auth writes it, with a memory per brand', async () => {
		const reads: string[] = [];
		const TOKEN_REVOCATIONS = { get: async (key: string) => { reads.push(key); return key === 'u:usr_1' ? { v: 1, before: 2000 } : null; } };
		const seen = await eachBrand({ TOKEN_REVOCATIONS }, (view) => isTokenRevoked(view.TOKEN_REVOCATIONS, { userId: 'usr_1', authTime: 1000 }));
		assert.deepEqual(seen, { home: true, other: true });
		assert.deepEqual(reads, ['u:usr_1', 'u:usr_1'], 'read once by each brand');
	});

	it('KV keys, object names, limits and queue messages', async () => {
		const kv = new Map<string, string>();
		const objects: string[] = [];
		const limited: string[] = [];
		const queue = new MemoryQueue();
		const env = {
			TUS_SESSIONS: { get: async (key: string) => kv.get(key) ?? null, put: async (key: string, value: string) => void kv.set(key, value) },
			VIEW_COUNTER: { idFromName: (name: string) => { objects.push(name); return { name }; } },
			SEARCH_LIMITER: { limit: async ({ key }: { key: string }) => { limited.push(key); return { success: limited.filter((k) => k === key).length < 3 }; } },
			MESSAGE_QUEUE: queue,
		};
		const seen = await eachBrand(env, async (view) => {
			const found = await view.TUS_SESSIONS.get('s1');
			await view.TUS_SESSIONS.put('s1', currentTenantId());
			view.VIEW_COUNTER.idFromName('v1');
			await view.MESSAGE_QUEUE.send({ type: 1 });
			return { found: found === null || found === currentTenantId(), allowed: (await view.SEARCH_LIMITER.limit({ key: 'ip:1' })).success };
		});
		assert.deepEqual(seen, { home: { found: true, allowed: true }, other: { found: true, allowed: true } });
		assert.equal(kv.size, 2);
		assert.equal(new Set(objects).size, 2);
		assert.equal(new Set(limited).size, 2);
		assert.deepEqual(queue.messages.map((m) => m.__aunTenant ?? 'default'), ['default', 'testbrand', 'default']);
	});

	it('a schedule runs once for each brand, on its own database', async () => {
		const env = { SEARCH_DB: new SqliteD1(), SEARCH_DB__TESTBRAND: new SqliteD1() };
		const worker = withTenancy({ scheduled: async (_c: unknown, view: any) => {
			await writeBan(view.SEARCH_DB, { userId: currentTenantId(), reason: null, bannedBy: 'x', bannedAt: 'x' } as never);
		} });
		await (worker.scheduled as (c: unknown, e: unknown, x: unknown) => Promise<void>)({ cron: '* * * * *' }, env, ctx);
		const who = async (db: SqliteD1) => (await db.prepare('SELECT user_id FROM videos_bans').bind().all<{ user_id: string }>()).results.map((r) => r.user_id);
		assert.deepEqual(await who(env.SEARCH_DB), ['default']);
		assert.deepEqual(await who(env.SEARCH_DB__TESTBRAND), ['testbrand']);
	});
});
