/** The kept copies of the keys that sign outgoing URLs: whose they are, how long they live, and what is never kept or logged. */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { bunnyLibraries, signingLibraries } from '../src/lib/bunny/libraries';
import { bunnySigningMiddleware, readCopyOwnersAhead } from '../src/middleware/bunny-signing';

const HOST = 'vz-test.b-cdn.net';
const VIDEO = '443418c1-dc70-43d9-944d-5388ab7dc4c3';
const realNow = Date.now;
const realConsole = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
afterEach(() => { Date.now = realNow; Object.assign(console, realConsole); });

/** A key store binding whose value can change or fail, counting its reads. */
function stored(value: string | Error) {
	const binding = { value, reads: 0, get: async () => { binding.reads++; if (binding.value instanceof Error) throw binding.value; return binding.value; } };
	return binding;
}

function bindings() {
	return { id: stored('1'), api: stored('api-key-one'), token: stored('token-key-one'), legacyApi: stored('old-api-key'), legacyToken: stored('old-token-key') };
}

/** A new env object, as every request gets one, over the same bindings. */
const envOf = (b: ReturnType<typeof bindings>) => ({
	bunny_stream_library_id: b.id, 'bunny-stream-key': b.api, BUNNY_TOKEN_KEY: b.token, bunny_hostname: HOST, BUNNY_SIGN_URLS: 'true',
	BUNNY_LEGACY_LIBRARY_ID: '2', BUNNY_LEGACY_STREAM_KEY: b.legacyApi, BUNNY_LEGACY_TOKEN_KEY: b.legacyToken, BUNNY_LEGACY_HOSTNAME: 'vz-old.b-cdn.net',
}) as any;
const keys = async (b: ReturnType<typeof bindings>) => (await signingLibraries(envOf(b))).map((l) => l.tokenKey);

const app = new Hono();
app.use('*', bunnySigningMiddleware);
app.get('/video', (c) => c.json({ id: VIDEO, playUrl: `https://${HOST}/${VIDEO}/playlist.m3u8` }));
app.get('/plain', (c) => c.json({ ok: true }));

describe('kept signing keys', () => {
	it('are read once for many requests, each with an env object of its own', async () => {
		const b = bindings();
		for (let i = 0; i < 5; i++) assert.match(await (await app.request('/video', {}, envOf(b))).text(), /bcdn_token=/);
		assert.deepEqual([b.id.reads, b.token.reads, b.legacyToken.reads], [1, 1, 1]);
	});

	it('belong to one environment and one key', async () => {
		const [one, two] = [bindings(), bindings()];
		two.token.value = 'token-key-two';
		assert.deepEqual(await keys(one), ['token-key-one', 'old-token-key']);
		assert.deepEqual(await keys(two), ['token-key-two', 'old-token-key']);
		assert.deepEqual(await keys(one), ['token-key-one', 'old-token-key']);
	});

	it('are read again after five minutes, so a changed key is used', async () => {
		const b = bindings();
		const start = realNow();
		Date.now = () => start;
		await keys(b);
		b.token.value = 'token-key-new';
		Date.now = () => start + 5 * 60_000 - 1;
		assert.equal((await keys(b))[0], 'token-key-one');
		Date.now = () => start + 5 * 60_000;
		assert.equal((await keys(b))[0], 'token-key-new');
	});

	it('are never kept when the read failed or was empty', async () => {
		console.error = console.warn = () => undefined;
		for (const bad of [new Error('store unavailable'), '']) {
			const b = bindings();
			b.token.value = bad;
			assert.equal((await keys(b))[0], '');
			b.token.value = 'token-key-back';
			assert.equal((await keys(b))[0], 'token-key-back');
		}
	});

	it('leave out the API key, which is read anew for every request that calls Bunny', async () => {
		const b = bindings();
		assert.ok((await signingLibraries(envOf(b))).every((l) => !('apiKey' in l)));
		assert.equal(b.api.reads + b.legacyApi.reads, 0);
		await bunnyLibraries(envOf(b));
		b.api.value = 'api-key-two';
		assert.equal((await bunnyLibraries(envOf(b)))[0].apiKey, 'api-key-two');
	});

	it('never appear in the log, whatever happens to them', async () => {
		const lines: string[] = [];
		for (const level of ['log', 'warn', 'error', 'info', 'debug'] as const) console[level] = (...args: unknown[]) => void lines.push(args.map((a) => (a instanceof Error ? a.stack : JSON.stringify(a))).join(' '));
		const b = bindings();
		await app.request('/video', {}, envOf(b));
		b.legacyToken.value = new Error('store unavailable');
		await app.request('/video', {}, envOf({ ...b, token: stored(''), legacyToken: stored(new Error('store unavailable')) }));
		assert.ok(lines.length > 0, 'the missing key is reported');
		assert.doesNotMatch(lines.join('\n'), /token-key|api-key/);
	});

	it('do not hold up an answer that has nothing to sign', async () => {
		const b = bindings();
		b.token.get = () => new Promise(() => {});
		assert.deepEqual(await (await app.request('/plain', {}, envOf(b))).json(), { ok: true });
	});
});

describe('copy owners looked up ahead', () => {
	it('never cost a route its answer, whatever URL is stored or however the lookup ends', async () => {
		console.warn = () => undefined;
		const down = { prepare: () => { throw new Error('down'); } };
		for (const file of ['thumbnail.jpg', 'thumbnail.jpg?%zz=1&token=x']) {
			await readCopyOwnersAhead({ ...envOf(bindings()), SEARCH_DB: down }, { id: 'v1', thumbnailUrl: `https://${HOST}/${VIDEO}/${file}` });
		}
	});
});
