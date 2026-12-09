/**
 * Rate limits and community upload sizes as admin settings (#1430): the binding limits stay the
 * ceilings (and must match EDGE_RATE_LIMIT_CEILINGS), a lower admin value is enforced by spending
 * more units per request, community sizes are whole MB 1..25, and nothing stored means the old values.
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import {
	COMMUNITY_UPLOAD_LIMITS,
	COMMUNITY_UPLOAD_LIMITS_KEY,
	EDGE_RATE_LIMIT_CEILINGS,
	EDGE_RATE_LIMITS_KEY,
	rateLimitChoices,
	rateLimitWeight,
} from '@al-ummah/shared-types';
import {
	clearPlatformLimitsCache,
	communityUploadLimitsNow,
	edgeRateLimitSetting,
	PlatformLimitsError,
	PlatformLimitsReadError,
	readCommunityUploadLimitsView,
	readEdgeRateLimitsView,
	saveCommunityUploadLimits,
	saveEdgeRateLimits,
} from '../src/lib/platform/limits';
import { createPlatformLimitsInternalRouter } from '../src/endpoints/platform/platformLimitsInternal';
import { edgeRateLimit } from '../src/middleware/bot-protection';
import { MemoryBucket } from './helpers';

const T = Date.parse('2026-12-09T12:00:00Z');
const MB = 1024 * 1024;

function bindingLimits(file: string): Map<string, number[]> {
	const out = new Map<string, number[]>();
	const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
	for (const m of text.matchAll(/"name":\s*"([A-Z_]+_LIMITER)"[^}]*"limit":\s*(\d+)/g)) {
		out.set(m[1]!, [...(out.get(m[1]!) ?? []), Number(m[2])]);
	}
	return out;
}

describe('rate limit ceilings', () => {
	for (const file of ['wrangler.jsonc', 'wrangler.qa.jsonc']) {
		it(`match every binding's limit in ${file}`, () => {
			const limits = bindingLimits(file);
			for (const [name, ceiling] of Object.entries(EDGE_RATE_LIMIT_CEILINGS)) {
				const seen = limits.get(name);
				assert.ok(seen && seen.length > 0, `${name} is not bound in ${file}`);
				for (const limit of seen) assert.equal(limit, ceiling, `${name} in ${file} is ${limit}, EDGE_RATE_LIMIT_CEILINGS says ${ceiling}`);
			}
		});
	}

	it('offers only values the binding can enforce exactly, highest first', () => {
		assert.deepEqual(rateLimitChoices(10), [10, 5, 3, 2, 1]);
		assert.deepEqual(rateLimitChoices(5), [5, 2, 1]);
		assert.equal(rateLimitWeight(10, 5), 2);
		assert.equal(rateLimitWeight(10, 10), 1);
		assert.equal(rateLimitWeight(10, undefined), 1);
		assert.equal(rateLimitWeight(10, 7), 1, 'a value that is not a choice falls back to the ceiling');
	});
});

describe('the rate limits setting', () => {
	beforeEach(() => clearPlatformLimitsCache());

	it('reads every binding at its ceiling when nothing is stored', async () => {
		const view = await readEdgeRateLimitsView({ global_settings: new MemoryBucket() as never }, true, T);
		assert.equal(view.isDefault, true);
		for (const row of view.rows) assert.equal(row.perMinute, EDGE_RATE_LIMIT_CEILINGS[row.name]);
	});

	it('saves a lower choice with who and when, and refuses values that are not choices or unknown names', async () => {
		const bucket = new MemoryBucket();
		const env = { global_settings: bucket as never };
		const view = await saveEdgeRateLimits(env, { COMMENT_LIMITER: 5 }, 'super-1', T);
		assert.equal(view.rows.find((r) => r.name === 'COMMENT_LIMITER')?.perMinute, 5);
		assert.equal(view.updatedBy, 'super-1');
		assert.ok(bucket.store.has(EDGE_RATE_LIMITS_KEY));
		await assert.rejects(saveEdgeRateLimits(env, { COMMENT_LIMITER: 7 }, 'super-1', T), (e: unknown) => e instanceof PlatformLimitsError && e.code === 'not_a_choice');
		await assert.rejects(saveEdgeRateLimits(env, { NOPE_LIMITER: 1 }, 'super-1', T), (e: unknown) => e instanceof PlatformLimitsError && e.code === 'unknown_limit');
	});

	it('enforces the lower value by spending more of the binding per request', async () => {
		const bucket = new MemoryBucket();
		await saveEdgeRateLimits({ global_settings: bucket as never }, { COMMENT_LIMITER: 5 }, 'super-1');
		const counts = new Map<string, number>();
		const COMMENT_LIMITER = {
			limit: async ({ key }: { key: string }) => {
				const n = (counts.get(key) ?? 0) + 1;
				counts.set(key, n);
				return { success: n <= EDGE_RATE_LIMIT_CEILINGS.COMMENT_LIMITER };
			},
		};
		const app = new Hono();
		app.use('*', async (c, next) => {
			c.set('auth' as never, { userId: 'usr_1' } as never);
			await next();
		});
		app.use('/c', edgeRateLimit('COMMENT_LIMITER', 'videos.comment'));
		app.post('/c', (c) => c.json({ ok: true }));
		const env = { COMMENT_LIMITER, global_settings: bucket, ABUSE_EVENTS: { writeDataPoint: () => {} } };
		const statuses: number[] = [];
		for (let i = 0; i < 6; i++) statuses.push((await app.request('/c', { method: 'POST' }, env)).status);
		assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429]);
	});
});

describe('the community upload sizes setting', () => {
	beforeEach(() => clearPlatformLimitsCache());

	it('defaults to the built-in sizes', async () => {
		const env = { global_settings: new MemoryBucket() as never };
		assert.deepEqual(await communityUploadLimitsNow(env, T), COMMUNITY_UPLOAD_LIMITS);
		const view = await readCommunityUploadLimitsView(env, true, T);
		assert.deepEqual([view.imageMb, view.gifMb, view.isDefault, view.range], [5, 10, true, { min: 1, max: 25 }]);
		assert.deepEqual(await communityUploadLimitsNow({}, T), COMMUNITY_UPLOAD_LIMITS);
	});

	it('saves whole MB within 1..25 and the upload checks use them', async () => {
		const bucket = new MemoryBucket();
		const env = { global_settings: bucket as never };
		await saveCommunityUploadLimits(env, { imageMb: 8, gifMb: 20 }, 'admin-1', T);
		assert.deepEqual(JSON.parse(bucket.store.get(COMMUNITY_UPLOAD_LIMITS_KEY)!).imageMb, 8);
		clearPlatformLimitsCache();
		assert.deepEqual(await communityUploadLimitsNow(env, T), { imageBytes: 8 * MB, gifBytes: 20 * MB });
		for (const bad of [{ imageMb: 0, gifMb: 5 }, { imageMb: 5, gifMb: 26 }, { imageMb: 2.5, gifMb: 5 }, { imageMb: '5', gifMb: 5 }]) {
			await assert.rejects(saveCommunityUploadLimits(env, bad as never, 'admin-1', T), PlatformLimitsError);
		}
	});

	it('reads a broken stored document as the defaults', async () => {
		const bucket = new MemoryBucket();
		bucket.store.set(COMMUNITY_UPLOAD_LIMITS_KEY, JSON.stringify({ imageMb: 999, gifMb: 'x' }));
		assert.deepEqual(await communityUploadLimitsNow({ global_settings: bucket as never }, T), COMMUNITY_UPLOAD_LIMITS);
	});
});

describe('internal routes', () => {
	beforeEach(() => clearPlatformLimitsCache());

	it('read and save both settings, answering 400 with the field on a refusal', async () => {
		const app = createPlatformLimitsInternalRouter();
		const env = { global_settings: new MemoryBucket() } as never;
		const put = (path: string, body: unknown) =>
			app.request(path, { method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }, env);

		const rate = (await (await app.request('/rate-limits', {}, env)).json()) as { result: { rows: unknown[] } };
		assert.equal(rate.result.rows.length, Object.keys(EDGE_RATE_LIMIT_CEILINGS).length);
		assert.equal((await put('/rate-limits', { limits: { SEARCH_LIMITER: 60 }, actorId: 'super-1' })).status, 200);
		const refused = await put('/rate-limits', { limits: { SEARCH_LIMITER: 61 }, actorId: 'super-1' });
		assert.equal(refused.status, 400);
		assert.deepEqual(((await refused.json()) as { field: string }).field, 'SEARCH_LIMITER');

		const ok = await put('/community-uploads', { imageMb: 3, gifMb: 4, actorId: 'admin-1' });
		assert.equal(ok.status, 200);
		const bad = await put('/community-uploads', { imageMb: 3, gifMb: 40, actorId: 'admin-1' });
		assert.equal(bad.status, 400);
		assert.equal(((await bad.json()) as { field: string }).field, 'gifMb');
		const got = (await (await app.request('/community-uploads', {}, env)).json()) as { result: { imageMb: number; gifMb: number } };
		assert.deepEqual([got.result.imageMb, got.result.gifMb], [3, 4]);
	});
});

describe('a storage read that fails (#2436 S4)', () => {
	beforeEach(() => clearPlatformLimitsCache());

	/** A bucket whose reads fail while `down` is set. */
	function flakyBucket(initial: Record<string, unknown>) {
		const bucket = new MemoryBucket(initial);
		const state = { down: true, gets: 0 };
		const get = bucket.get.bind(bucket);
		(bucket as unknown as { get: (key: string) => Promise<unknown> }).get = async (key: string) => {
			state.gets++;
			if (state.down) throw new Error('R2 unavailable');
			return get(key);
		};
		return { bucket, state };
	}

	it('is never cached: that request uses the defaults, the next one reads again and gets the stored values', async () => {
		const { bucket, state } = flakyBucket({
			[EDGE_RATE_LIMITS_KEY]: { limits: { SEARCH_LIMITER: 60 }, updatedAt: null, updatedBy: null },
			[COMMUNITY_UPLOAD_LIMITS_KEY]: { imageMb: 3, gifMb: 4, updatedAt: null, updatedBy: null },
		});
		const env = { global_settings: bucket } as never;
		assert.equal(await edgeRateLimitSetting(env, 'SEARCH_LIMITER', T), undefined, 'the binding’s own limit for this request');
		assert.deepEqual(await communityUploadLimitsNow(env, T), COMMUNITY_UPLOAD_LIMITS);
		state.down = false;
		// Within the 30 s cache window: read again, not the failed answer
		assert.equal(await edgeRateLimitSetting(env, 'SEARCH_LIMITER', T + 1000), 60);
		assert.deepEqual(await communityUploadLimitsNow(env, T + 1000), { imageBytes: 3 * MB, gifBytes: 4 * MB });
	});

	it('a fresh read throws, and the internal GETs answer 503 rather than the defaults', async () => {
		const { bucket } = flakyBucket({ [EDGE_RATE_LIMITS_KEY]: { limits: { SEARCH_LIMITER: 60 }, updatedAt: null, updatedBy: null } });
		const env = { global_settings: bucket } as never;
		await assert.rejects(readEdgeRateLimitsView(env, true, T), PlatformLimitsReadError);
		await assert.rejects(readCommunityUploadLimitsView(env, true, T), PlatformLimitsReadError);
		const app = createPlatformLimitsInternalRouter();
		for (const path of ['/rate-limits', '/community-uploads']) {
			const res = await app.request(path, {}, env);
			assert.equal(res.status, 503, path);
			assert.equal(((await res.json()) as { code: string }).code, 'storage_unavailable');
		}
	});
});
