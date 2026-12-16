import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkOldBuildServed, parseBuild } from '../skew-check.ts';

const HTML = `<html data-dpl-id="abc-1-1"><script src="/_next/static/chunks/webpack-1.js?dpl=abc-1-1"></script><script src="/_next/static/chunks/app/%5Blocale%5D/page-2.js"></script><script src="/_next/static/chunks/webpack-1.js"></script></html>`;

const fakeFetch = (status: (url: string) => number) =>
	(async (url: string | URL) => new Response('x', { status: status(String(url)) })) as unknown as typeof fetch;

describe('skew check', () => {
	it('reads the deployment id and unique chunks of a page', () => {
		assert.deepEqual(parseBuild(HTML), { deploymentId: 'abc-1-1', chunks: ['/_next/static/chunks/webpack-1.js', '/_next/static/chunks/app/%5Blocale%5D/page-2.js'] });
		assert.deepEqual(parseBuild('<html>'), { deploymentId: null, chunks: [] });
	});

	const before = { app: 'web', url: 'https://videos.stage.alummahnow.net/en', ...parseBuild(HTML) };

	it('passes when the old chunks load with ?dpl, and counts the ones only the old build has', async () => {
		const r = await checkOldBuildServed(before, fakeFetch((u) => (u.includes('dpl=') ? 200 : u.includes('page-2') ? 404 : 200)));
		assert.equal(r.ok, true);
		assert.match(r.detail, /2 chunk\(s\) served, 1 of them only through skew protection/);
	});

	it('fails when an old chunk is gone', async () => {
		const r = await checkOldBuildServed(before, fakeFetch((u) => (u.includes('page-2') ? 404 : 200)));
		assert.equal(r.ok, false);
		assert.match(r.detail, /page-2\.js\?dpl=abc-1-1 answered 404/);
	});

	const noWait = { attempts: 3, delayMs: 0, sleep: async () => {} };

	it('retries an old chunk while its preview URL is still starting (5xx, network error)', async () => {
		let calls = 0;
		const flaky = (async (url: string | URL) => {
			if (String(url).includes('dpl=')) {
				calls++;
				if (calls === 1) return new Response('x', { status: 522 });
				if (calls === 2) throw new Error('fetch failed');
			}
			return new Response('x', { status: 200 });
		}) as unknown as typeof fetch;
		const r = await checkOldBuildServed(before, flaky, 8, noWait);
		assert.equal(r.ok, true, r.detail);
	});

	it('fails when the old chunk keeps answering 5xx', async () => {
		const r = await checkOldBuildServed(before, fakeFetch((u) => (u.includes('dpl=') ? 522 : 200)), 8, noWait);
		assert.equal(r.ok, false);
		assert.match(r.detail, /answered 522 \(after 3 tries\)/);
	});

	it('does not retry a 404: the old chunk is gone', async () => {
		let dplCalls = 0;
		const r = await checkOldBuildServed(
			before,
			fakeFetch((u) => (u.includes('dpl=') && u.includes('page-2') ? (dplCalls++, 404) : 200)),
			8,
			noWait,
		);
		assert.equal(r.ok, false);
		assert.equal(dplCalls, 1);
	});

	it('a timeout on the chunk without ?dpl is noted, never thrown (v2026.12.15.9)', async () => {
		const slow = (async (url: string | URL) => {
			if (!String(url).includes('dpl=')) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
			return new Response('x', { status: 200 });
		}) as unknown as typeof fetch;
		const r = await checkOldBuildServed(before, slow, 8, noWait);
		assert.equal(r.ok, true, r.detail);
		assert.match(r.detail, /not counted \(information only\): \/_next\/static\/chunks\/webpack-1\.js without \?dpl: The operation was aborted due to timeout/);
	});

	it('a timeout on the old chunk becomes a FAIL naming the URL, the build and the error', async () => {
		const timeout = (async (url: string | URL) => {
			if (String(url).includes('dpl=')) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
			return new Response('x', { status: 200 });
		}) as unknown as typeof fetch;
		const r = await checkOldBuildServed(before, timeout, 8, noWait);
		assert.equal(r.ok, false);
		assert.match(r.detail, /https:\/\/videos\.stage\.alummahnow\.net\/_next\/static\/chunks\/webpack-1\.js\?dpl=abc-1-1 answered The operation was aborted due to timeout \(after 3 tries\)/);
	});

	it('anything else that throws becomes a FAIL, never an exception', async () => {
		const r = await checkOldBuildServed({ ...before, url: 'not a url' }, fakeFetch(() => 200), 8, noWait);
		assert.equal(r.ok, false);
		assert.match(r.detail, /old build abc-1-1 on not a url: the check stopped: /);
	});

	it('has nothing to check for a build from before skew protection', async () => {
		const r = await checkOldBuildServed({ ...before, deploymentId: null }, fakeFetch(() => 500));
		assert.equal(r.ok, true);
	});

	it('at 0% a chunk counts only when the candidate answered', async () => {
		const headers = { 'Cloudflare-Workers-Version-Overrides': 'w="v"', 'X-Release-Check': 'v' };
		const answers = (list: { status: number; ok: boolean }[]) => {
			let n = 0;
			return (async (url: string | URL, init?: RequestInit) => {
				assert.equal((init?.headers as Record<string, string>)['X-Release-Check'], 'v');
				if (!String(url).includes('dpl=')) return new Response('x');
				const { status, ok } = list[Math.min(n++, list.length - 1)];
				return new Response('x', { status, headers: ok ? { 'X-Release-Check': 'ok' } : {} });
			}) as unknown as typeof fetch;
		};
		const run = (list: { status: number; ok: boolean }[]) => checkOldBuildServed(before, answers(list), 1, noWait, headers);
		assert.equal((await run([{ status: 200, ok: true }])).ok, true);
		// An old version that serves the chunk proves nothing, and one that lacks it fails nothing: asked again
		assert.equal((await run([{ status: 200, ok: false }, { status: 404, ok: false }, { status: 200, ok: true }])).ok, true);
		const never = await run([{ status: 200, ok: false }]);
		assert.equal(never.ok, false);
		assert.match(never.detail, /answered 200, not from the candidate \(after 3 tries\)/);
		assert.match((await run([{ status: 404, ok: true }, { status: 200, ok: true }])).detail, /answered 404:/);
		// The plain chunk is only counted when the candidate says it lacks it
		for (const [ok, counted] of [[true, 1], [false, 0]] as const) {
			const f = (async (url: string | URL) =>
				new Response('x', String(url).includes('dpl=') ? { headers: { 'X-Release-Check': 'ok' } } : { status: 404, headers: ok ? { 'X-Release-Check': 'ok' } : {} })) as unknown as typeof fetch;
			assert.match((await checkOldBuildServed(before, f, 1, noWait, headers)).detail, new RegExp(`${counted} of them only through`));
		}
		// After the promote nobody is asked to prove anything
		assert.equal((await checkOldBuildServed(before, fakeFetch(() => 200), 1, noWait)).ok, true);
	});

	it('sends the version override to reach a candidate at 0%', async () => {
		const seen: string[] = [];
		const f = (async (_u: string | URL, init?: RequestInit) => {
			seen.push(String((init?.headers as Record<string, string>)['Cloudflare-Workers-Version-Overrides']));
			return new Response('x', { status: 200 });
		}) as unknown as typeof fetch;
		await checkOldBuildServed(before, f, 1, noWait, { 'Cloudflare-Workers-Version-Overrides': 'w="v"' });
		assert.deepEqual(seen, ['w="v"', 'w="v"']);
	});
});
