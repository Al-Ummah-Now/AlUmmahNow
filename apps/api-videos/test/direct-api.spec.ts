/**
 * The website's direct reads of this API (apps/web/src/lib/http/direct-api.ts), between two Workers in workerd: the
 * same question is asked through the binding and on the public address, and the API must answer both the same. Who is
 * asking always comes from what Cloudflare said about the visitor.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as workerModule from '../src/index';
import { isDirectRead } from '../../web/src/lib/http/direct-api';
import { libraryEnv } from './library-fixture';

const HERE = dirname(fileURLToPath(import.meta.url));
const fromWrangler = createRequire(createRequire(import.meta.url).resolve('wrangler/package.json'));
const { Miniflare } = fromWrangler('miniflare');
const { build } = fromWrangler('esbuild');

const VISITOR = '203.0.113.7';
let mf: any;

async function bundle(entry: string): Promise<string> {
	const { outputFiles } = await build({
		entryPoints: [join(HERE, 'direct-api', entry)], bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2024',
		conditions: ['workerd', 'worker', 'browser', 'import'], external: ['cloudflare:*', 'node:*'], logLevel: 'error',
	});
	return outputFiles[0].text;
}

before(async () => {
	const config = readFileSync(join(HERE, '../../web/wrangler.qa.jsonc'), 'utf8');
	const common = { modules: true, compatibilityDate: /"compatibility_date": "([\d-]+)"/.exec(config)![1], compatibilityFlags: ['nodejs_compat'] };
	const [web, api] = await Promise.all([bundle('web-worker.ts'), bundle('api-worker.ts')]);
	const site = (name: string, bindings: object, services: object = {}) => ({ ...common, name, script: web, bindings, serviceBindings: services, outboundService: 'internet' });
	mf = new Miniflare({ workers: [
		site('direct', { API_URL: 'https://api.test' }, { API_VIDEOS: 'api' }),
		site('public', { API_URL: 'https://api.test' }),
		{ ...common, name: 'api', script: api, bindings: { WHERE: 'binding' } },
		// The open internet: the API on its public address, and another host
		{ ...common, name: 'internet', script: `export default { fetch(r, env) { return new URL(r.url).host === 'api.test' ? env.API.fetch(r) : new Response('elsewhere', { headers: { 'X-Where': 'elsewhere' } }) } }`, serviceBindings: { API: 'public-api' } },
		{ ...common, name: 'public-api', script: api, bindings: { WHERE: 'public' } },
	] });
	await mf.ready;
});
after(() => mf?.dispose());

type Ask = { path: string; at?: string; method?: string; headers?: Record<string, string>; redirect?: string; abortMs?: number; asRequest?: boolean; host?: string };
async function ask(site: 'direct' | 'public', question: Ask, visitor: { headers?: Record<string, string>; country?: string } = {}) {
	const worker = await mf.getWorker(site);
	const response = await worker.fetch('https://www.test/', { method: 'POST', body: JSON.stringify(question), headers: { 'CF-Connecting-IP': VISITOR, 'CF-IPCountry': 'DE', ...visitor.headers }, cf: { country: visitor.country ?? 'DE' } });
	return await response.json() as any;
}
const seen = async (question: Ask, visitor?: Parameters<typeof ask>[2]) => JSON.parse((await ask('direct', question, visitor)).text);

describe("the website's direct reads", () => {
	it('go through the binding, under the public URL: same brand lookup and edge-cache key', async () => {
		const answers = [];
		for (const site of ['direct', 'public'] as const) {
			const answer = await ask(site, { path: '/echo' });
			assert.equal(answer.headers['x-where'], site === 'direct' ? 'binding' : 'public');
			const { url, method, cacheKey, knownBrand } = JSON.parse(answer.text);
			answers.push({ url, method, cacheKey, knownBrand });
		}
		assert.deepEqual(answers[0], answers[1]);
		assert.equal(answers[0].url, 'https://api.test/api/categories?as=%2Fecho');
	});

	it("carry the visitor's address, country, sign-in, channel and lists", async () => {
		const headers = { Authorization: 'Bearer t', channelId: 'ch1', 'X-Viewer-Blocks': 'b', 'X-Not-Interested': 'n', 'X-AUN-Viewer-UA': 'ua' };
		for (const asRequest of [false, true]) {
			const got = await seen({ path: '/echo', headers, asRequest });
			assert.equal(got.headers['cf-connecting-ip'], VISITOR);
			assert.equal(got.headers['cf-ipcountry'], 'DE');
			assert.equal(got.country, 'DE');
			for (const [name, value] of Object.entries(headers)) assert.equal(got.headers[name.toLowerCase()], value);
		}
	});

	it("name each visitor by their own address, never by the website's", async () => {
		const key = async (address: string) => (await seen({ path: '/echo' }, { headers: { 'CF-Connecting-IP': address } })).limiterKey;
		assert.deepEqual([await key('203.0.113.7'), await key('203.0.113.8')], ['ip:203.0.113.7', 'ip:203.0.113.8']);
		// A page asked for by another of our Workers (a version's preview address) has no visitor's address
		assert.equal(await key('2a06:98c0:3600::103'), null);
	});

	it('take no address or country from a header on the call, whoever wrote it', async () => {
		const forged = { 'CF-Connecting-IP': '198.51.100.1', 'cf-ipcountry': 'XX', 'X-Forwarded-For': '198.51.100.1', 'X-Real-IP': '198.51.100.1', 'True-Client-IP': '198.51.100.1', 'CF-Worker': 'x' };
		const got = await seen({ path: '/echo', headers: forged }, { headers: { 'X-Forwarded-For': '198.51.100.1', 'X-Real-IP': '198.51.100.1' } });
		assert.equal(got.headers['cf-connecting-ip'], VISITOR);
		assert.equal(got.headers['cf-ipcountry'], 'DE');
		assert.equal(got.limiterKey, `ip:${VISITOR}`);
		assert.ok(!JSON.stringify(got).includes('198.51.100.1'));
	});

	it('leave all that is not named on the public address', async () => {
		for (const at of ['/api/search', '/api/videos/search', '/api/prayer-times', '/api/videos/v1/collaborators', '/api/videos/v1/translated-metadata', '/api/me/features', '/api/new-one']) {
			assert.equal((await ask('direct', { path: '/echo', at })).headers['x-where'], 'public', at);
		}
		assert.ok(!isDirectRead('https://api.test/api/videos?q=quran'));
	});

	it("are answered by the API's own routes, the named ones as expected", async () => {
		const { env } = await libraryEnv({ videos: 8, channels: 2 });
		const limited: string[] = [];
		const names = [...readFileSync(join(HERE, '../wrangler.qa.jsonc'), 'utf8').matchAll(/"name": "(\w+_LIMITER)"/g)].map((match) => match[1]);
		assert.ok(names.includes('SEARCH_LIMITER') && names.length > 5);
		for (const name of names) env[name] = { limit: async () => { limited.push(name); return { success: true }; } };
		const module = workerModule as any;
		const api = module.default?.default ?? module.default;
		const get = async (path: string) => {
			const response = await api.fetch(new Request(`https://api.test${path}`, { headers: { 'CF-Connecting-IP': VISITOR } }), env, { waitUntil() {}, passThroughOnException() {} });
			await response.text();
			return response.status;
		};
		for (const path of ['/api/discovery/home?limit=12&language=en', '/api/discovery/featured?surface=home&language=en', '/api/categories', '/api/live-streams?status=live&limit=12', '/api/videos?limit=15', '/api/videos/v1', '/api/channels/c1', '/api/sites/by-channel/c1']) {
			assert.ok(isDirectRead(`https://api.test${path}`), path);
			assert.ok((await get(path)) < 500, path);
			assert.deepEqual(limited, [], path);
		}
		// And another one, to compare
		await get('/api/videos?q=lesson');
		assert.deepEqual(limited, ['SEARCH_LIMITER']);
	});

	it('leave writes and other hosts on the open internet', async () => {
		assert.equal((await ask('direct', { path: '/echo', method: 'POST' })).headers['x-where'], 'public');
		assert.equal((await ask('direct', { path: '/', host: 'api.test.evil.test' })).headers['x-where'], 'elsewhere');
	});

	it('give the same errors, redirects and bodies as the public address', async () => {
		for (const question of [{ path: '/status/404' }, { path: '/status/429' }, { path: '/status/500' }, { path: '/status/503' }, { path: '/none' }, { path: '/moved' }, { path: '/moved', redirect: 'manual' }, { path: '/stream' }]) {
			const [direct, open] = await Promise.all([ask('direct', question), ask('public', question)]);
			const same = (a: any) => ({ status: a.status, text: a.text, ref: a.headers['x-error-ref'], retry: a.headers['retry-after'], location: a.headers.location, type: a.headers['content-type'] });
			assert.deepEqual(same(direct), same(open), JSON.stringify(question));
		}
		assert.equal((await ask('direct', { path: '/moved' })).text, 'elsewhere');
	});

	it('stream: the start is there before the end is written', async () => {
		const answer = await ask('direct', { path: '/stream' });
		assert.equal(answer.text, 'first last');
		assert.ok(answer.endedAfter - answer.headersAfter >= 400, `${answer.headersAfter} then ${answer.endedAfter}`);
	});

	it('end at the time limit they were given', async () => {
		for (const site of ['direct', 'public'] as const) {
			const answer = await ask(site, { path: '/slow', abortMs: 200 });
			assert.equal(answer.error, 'TimeoutError', site);
			assert.ok(answer.endedAfter < 2500);
		}
	});

	it('ask the public address when the call itself breaks', async () => {
		const answer = await ask('direct', { path: '/broken' });
		assert.deepEqual([answer.status, answer.text, answer.headers['x-where']], [200, 'ok', 'public']);
	});
});
