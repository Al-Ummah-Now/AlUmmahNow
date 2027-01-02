/**
 * POST /api/ads/count (wiki AUN-ADS §8, §13; docs/features/ads.md §Counting): what counts, what is dropped, and that five values
 * are all that is ever kept.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AD_COUNT_FIELDS, forgetFeatureSwitches, isAutomatedAgent, readAdCount, writeFeatureSwitch } from '@al-ummah/shared-types';
import { isPersonsBrowser } from '../src/lib/ads/count';
import worker from '../src/index';
import { SqliteD1 } from './search-sqlite-d1';

const DAY = 86_400_000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const id = (n: number) => `adc_${n.toString(16).padStart(32, '0')}`;
const EN = id(1);
const AR = id(2);
const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const OURS = 'https://videos.example';
const message = { creative: EN, surface: 'home', platform: 'web', language: 'en', event: 'shown' };

type Point = { indexes?: string[]; blobs?: string[]; doubles?: number[] };

async function setup(over: Record<string, unknown> = {}) {
	const db = new SqliteD1() as unknown as D1Database;
	const sql = (text: string, ...args: unknown[]) => db.prepare(text).bind(...args).run();
	await sql("INSERT INTO ad_sponsors (id, name_en, name_ar, website, kind, created_by, created_at, updated_at) VALUES ('ads_1', 'Dalw', 'x', 'https://dalw.example', 'sponsor', 'a', ?, ?)", at(-DAY), at(-DAY));
	for (const [revision, creatives] of [[1, [[EN, 'en'], [AR, 'ar']]], [2, [[id(3), 'en']]]] as const) {
		await sql(
			`INSERT INTO ad_campaign_revisions (campaign_id, revision, sponsor_id, sponsor_name_en, sponsor_name_ar, sponsor_kind, sponsor_website, link_url, image_key, surfaces, platforms, languages, starts_at, ends_at, weight, created_by, created_at)
			 VALUES ('adk_1', ?, 'ads_1', 'Dalw', 'x', 'sponsor', 'https://dalw.example', 'https://dalw.example/wells', '/ads/x.jpg', '["home"]', '["web","ios"]', '["en","ar"]', ?, ?, 1, 'a', ?)`,
			revision, at(-DAY), at(DAY), at(-DAY),
		);
		for (const [creative, language] of creatives) await sql("INSERT INTO ad_creatives (id, campaign_id, revision, language, headline, alt, created_at) VALUES (?, 'adk_1', ?, ?, 'x', 'x', ?)", creative, revision, language, at(-DAY));
	}
	await sql("INSERT INTO ad_campaigns (id, sponsor_id, name, status, revision, approved_revision, starts_at, ends_at, created_by, created_at, updated_at) VALUES ('adk_1', 'ads_1', 'x', 'approved', 2, 1, ?, ?, 'a', ?, ?)", at(-DAY), at(DAY), at(-DAY), at(-DAY));
	await sql("INSERT INTO ad_platforms (platform, enabled, updated_by, updated_at) VALUES ('web', 1, 'a', ?)", at(-DAY));
	const points: Point[] = [];
	const env = { SEARCH_DB: db, ENVIRONMENT: 'test', CORS_ORIGINS: OURS, INTERNAL_API_KEY: 'test-key', AD_COUNT_LIMITER: { limit: async () => ({ success: true }) }, AD_EVENTS: { writeDataPoint: (p: Point) => void points.push(p) }, ...over };
	await writeFeatureSwitch(env as never, { key: 'ads', enabled: true, expectedVersion: 0, actorId: 'a', currentStored: false });
	forgetFeatureSwitches();
	// As a browser and our apps send it: `web` says where from, an app doesn't
	const send = async (body: unknown, headers: Record<string, string> = {}) => {
		const web = (body as { platform?: unknown } | null)?.platform === 'web' || typeof body === 'string';
		const res = await worker.fetch(
			new Request('https://videos.api.example/api/v1/ads/count', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'Content-Type': 'text/plain', 'User-Agent': SAFARI, 'CF-Connecting-IP': '203.0.113.42', ...(web ? { Origin: OURS } : {}), ...headers } }),
			env as never,
			{ waitUntil() {}, passThroughOnException() {} } as never,
		);
		assert.deepEqual([res.status, await res.text()], [204, ''], 'always the same answer');
		return points.splice(0);
	};
	return { db, env, send, sql };
}

beforeEach(forgetFeatureSwitches);
afterEach(forgetFeatureSwitches);

describe('POST /api/ads/count', () => {
	it('keeps the five values and nothing about who sent them', async () => {
		const { send } = await setup();
		const kept = [{ indexes: [EN], blobs: [EN, 'home', 'web', 'en', 'shown'], doubles: [1] }];
		assert.deepEqual(await send(message), kept);
		assert.deepEqual(await send(message, { Authorization: 'Bearer abc.def.ghi', Cookie: 'session=x', channelId: 'ch_1', 'Content-Type': 'application/json' }), kept);
		assert.deepEqual((await send({ ...message, creative: AR, language: 'ar', event: 'opened' }))[0]!.blobs, [AR, 'home', 'web', 'ar', 'opened']);
		assert.deepEqual([...AD_COUNT_FIELDS].sort(), ['creative', 'event', 'language', 'platform', 'surface']);
	});

	it('a message with any other field is dropped whole', async () => {
		const { send } = await setup();
		for (const extra of ['userId', 'videoId', 'url', 'device', 'time', 'session']) {
			assert.equal(readAdCount({ ...message, [extra]: 'x' }), null);
			assert.deepEqual(await send({ ...message, [extra]: 'x' }), [], extra);
		}
		for (const bad of ['', 'x', '[]', 'null', JSON.stringify({ ...message, event: 'seen' }), JSON.stringify({ ...message, creative: undefined }), `${JSON.stringify(message)}${' '.repeat(300)}`]) assert.deepEqual(await send(bad), [], bad.slice(0, 20));
	});

	it('drops automated browsers, search engines and a sender that does not say what it is', async () => {
		const { send } = await setup();
		for (const agent of [
			'', 'Mozilla/5.0 HeadlessChrome/140.0', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'Mozilla/5.0 (compatible; bingbot/2.0)', 'Chrome-Lighthouse',
			'Mozilla/5.0 (Linux; Android 6.0.1) Chrome/140.0 Mobile Safari/537.36 (compatible; GoogleOther)', 'Mozilla/5.0 (compatible; Google-InspectionTool/1.0;)', 'Mediapartners-Google',
			'facebookexternalhit/1.1', 'meta-externalagent/1.1', 'Mozilla/5.0 (compatible; Yahoo! Slurp)', 'node', 'undici', 'axios/1.7.2', 'node-fetch/1.0',
		]) assert.deepEqual(await send(message, { 'User-Agent': agent }), [], agent);
		assert.equal(isPersonsBrowser('Mozilla/5.0 (Linux; Android 14; CUBOT KINGKONG 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36'), true);
		for (const person of [SAFARI, 'okhttp/5.1.0', 'aun-apple', 'Mozilla/5.0 (Linux; Android 15; SM-S931B) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36 Telegram-Android/11.4.2 (Samsung SM-S931B; Android 15; SDK 35; HIGH)']) assert.equal(isPersonsBrowser(person), true, person);
		assert.equal(isAutomatedAgent(SAFARI), false);
	});

	it('drops an ad that does not show there now', async () => {
		const { send, sql } = await setup();
		for (const [why, change] of [
			['unknown', { creative: id(99) }],
			['a version nobody approved', { creative: id(3) }],
			['another language', { language: 'ar' }],
			['a place it is not in', { surface: 'watch' }],
			['a platform that is off', { platform: 'ios' }],
			['a platform that is not open', { platform: 'tv' }],
		] as const) assert.deepEqual(await send({ ...message, ...change }), [], why);
		for (const [why, change, back] of [
			['stopped', "UPDATE ad_campaigns SET status = 'stopped', stopped_at = 'x', stop_reason = 'x'", "UPDATE ad_campaigns SET status = 'approved', stopped_at = NULL, stop_reason = NULL"],
			['ended', `UPDATE ad_campaigns SET ends_at = '${at(-600_000)}'`, `UPDATE ad_campaigns SET ends_at = '${at(DAY)}'`],
			['not started', `UPDATE ad_campaigns SET starts_at = '${at(600_000)}'`, `UPDATE ad_campaigns SET starts_at = '${at(-DAY)}'`],
			['deleted', "UPDATE ad_campaigns SET deleted_at = 'x'", 'UPDATE ad_campaigns SET deleted_at = NULL'],
			['a refused sponsor', "UPDATE ad_sponsors SET refused_at = 'x'", 'UPDATE ad_sponsors SET refused_at = NULL'],
		] as const) {
			await sql(change);
			assert.deepEqual(await send(message), [], why);
			await sql(back);
			assert.equal((await send(message)).length, 1, `${why}, undone`);
		}
		await sql(`UPDATE ad_campaigns SET ends_at = '${at(-60_000)}'`);
		assert.equal((await send(message)).length, 1, 'a page that was open when it ended');
	});

	it('another website can make nobody count, and an app says no website', async () => {
		const { send, sql } = await setup();
		await sql("INSERT INTO ad_platforms (platform, enabled, updated_by, updated_at) VALUES ('ios', 1, 'a', 'x')");
		const app = { ...message, platform: 'ios' };
		assert.equal((await send(message)).length, 1);
		for (const origin of ['https://evil.example', 'null', `${OURS}.evil.example`, '']) assert.deepEqual(await send(message, { Origin: origin }), [], origin);
		assert.equal((await send(app)).length, 1);
		for (const origin of ['https://evil.example', 'null', OURS]) assert.deepEqual(await send(app, { Origin: origin }), [], `app, ${origin}`);
	});

	it('nothing counts while the switch is off, and nothing is asked of a limiter', async () => {
		const asked: string[] = [];
		const limiter = { limit: async ({ key }: { key: string }) => (asked.push(key), { success: false }) };
		const abuse: Point[] = [];
		const { env, send } = await setup({ ADS_LIMITER: limiter, AD_COUNT_LIMITER: limiter, ABUSE_EVENTS: { writeDataPoint: (p: Point) => void abuse.push(p) } });
		await writeFeatureSwitch(env as never, { key: 'ads', enabled: false, expectedVersion: 1, actorId: 'a', currentStored: true });
		forgetFeatureSwitches();
		assert.deepEqual(await send(message), []);
		assert.deepEqual([asked, abuse], [[], []]);
	});

	it('one address can send only so many, apart from its reads, and the address is in no point', async () => {
		const keys: string[] = [];
		let left = 2;
		const { send } = await setup({ ADS_LIMITER: { limit: async ({ key }: { key: string }) => (keys.push(key), { success: left-- > 0 }) } });
		const counted = [await send(message), await send(message), await send(message)];
		assert.deepEqual(counted.map((p) => p.length), [1, 1, 0]);
		assert.deepEqual([...new Set(keys)], ['ad-count:203.0.113.42']);
		assert.ok(!JSON.stringify(counted).includes('203.0.113'));
	});

	it('counts the same ad and event from one network 20 times a minute, and the rest again in the next', async () => {
		let used = new Map<string, number>();
		const { send } = await setup({ AD_COUNT_LIMITER: { limit: async ({ key }: { key: string }) => (used.set(key, (used.get(key) ?? 0) + 1), { success: used.get(key)! <= 20 }) } });
		const times = async (n: number, body: unknown, ip: string | ((i: number) => string)) => {
			let counted = 0;
			for (let i = 0; i < n; i++) counted += (await send(body, { 'CF-Connecting-IP': typeof ip === 'string' ? ip : ip(i + 1) })).length;
			return counted;
		};
		assert.equal(await times(25, message, '203.0.113.42'), 20);
		assert.equal(await times(2, { ...message, event: 'opened' }, '203.0.113.42'), 2, 'the other event');
		assert.equal(await times(2, { ...message, creative: AR, language: 'ar' }, '203.0.113.42'), 2, 'another ad');
		assert.equal(await times(2, message, '203.0.113.43'), 2, 'another address');
		assert.equal(await times(25, message, (i) => `2001:db8:1:2::${i}`), 20, 'a home has a whole /64 of addresses');
		for (const key of used.keys()) assert.match(key, /^[0-9a-f]{64}$/, 'neither the address nor the ad can be read from it');
		used = new Map();
		assert.equal(await times(1, message, '203.0.113.42'), 1);
	});

	it('reads no more of a message than fits, and nothing of it over the limit of the address', async () => {
		let left = 1;
		const { env } = await setup({ ADS_LIMITER: { limit: async () => ({ success: left-- > 0 }) } });
		const readOf = async () => {
			let pulled = 0;
			// Nobody says how long it is, and it would go on for a megabyte
			const body = new ReadableStream({ pull(c) { pulled++; if (pulled > 1000) c.close(); else c.enqueue(new Uint8Array(1024).fill(32)); } }, { highWaterMark: 0 });
			await worker.fetch(new Request('https://videos.api.example/api/v1/ads/count', { method: 'POST', body, duplex: 'half', headers: { 'User-Agent': SAFARI, Origin: OURS, 'CF-Connecting-IP': '203.0.113.42' } } as RequestInit), env as never, { waitUntil() {}, passThroughOnException() {} } as never);
			return pulled;
		};
		assert.ok((await readOf()) <= 2, 'it stops at the first piece that is too long');
		assert.equal(await readOf(), 0);
	});

	it("only an ad that may show there uses up its own limit", async () => {
		const keys: string[] = [];
		const { send } = await setup({ AD_COUNT_LIMITER: { limit: async ({ key }: { key: string }) => (keys.push(key), { success: true }) } });
		for (const wrong of [{ surface: 'watch' }, { language: 'ar' }, { platform: 'ios' }, { creative: id(3) }]) await send({ ...message, ...wrong });
		assert.deepEqual(keys, []);
		await send(message);
		assert.equal(keys.length, 1);
	});

	it('counts nothing when that limiter cannot answer', async () => {
		const broken = { limit: async () => { throw new Error('down'); } };
		for (const [why, over, headers] of [
			['it fails', { AD_COUNT_LIMITER: broken }, {}],
			['it is not there', { AD_COUNT_LIMITER: undefined }, {}],
			['there is no key to hash with', { INTERNAL_API_KEY: undefined }, {}],
			['nobody knows the address', {}, { 'CF-Connecting-IP': '' }],
			["it is one of Cloudflare's own", {}, { 'CF-Connecting-IP': '2a06:98c0:3600::103' }],
		] as const) assert.deepEqual(await (await setup(over)).send(message, headers), [], why);
		assert.equal((await (await setup({ ADS_LIMITER: broken })).send(message)).length, 1, 'the loose limit lets through, as for reading');
	});

	it('the three environments have the limit, each its own', () => {
		const text = ['wrangler.jsonc', 'wrangler.qa.jsonc'].map((f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')).join();
		const found = [...text.matchAll(/"AD_COUNT_LIMITER", "namespace_id": "(\d+)", "simple": \{ "limit": 20, "period": 60 \}/g)].map((m) => m[1]);
		assert.equal(new Set(found).size, 3);
		for (const id of found) assert.equal(text.split(`"namespace_id": "${id}"`).length, 2, `${id} is used once`);
	});

	it('answers the same without a dataset or a database', async () => {
		const { send, sql } = await setup({ AD_EVENTS: undefined });
		await send(message);
		await sql('DROP TABLE ad_platforms');
		await send(message);
	});
});
