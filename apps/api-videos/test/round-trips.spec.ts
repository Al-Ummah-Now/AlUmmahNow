/**
 * How many times each page's API answer waits for storage, one wait after another, in a fresh isolate and in one that
 * has answered before (docs/operations/page-speed.md). Counted, not timed. A higher number means that a read now waits
 * for another one: read it beside the others, or raise the number here on purpose.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { RoundTrips } from './round-trips';

const TRIPS = join(__dirname, 'round-trips-of.ts');

/** Each path in a process of its own: the copies an isolate keeps are module state. */
function trips(path: string, cryptoDelay = 0): Promise<{ status: number; body: any; rounds: number; steps: string[][]; later: string[] }[]> {
	return new Promise((resolve, reject) => {
		execFile(process.execPath, [...process.execArgv.filter((arg) => !arg.startsWith('--test')), TRIPS, path, String(cryptoDelay)], { maxBuffer: 1 << 24, env: { ...process.env, NODE_TEST_CONTEXT: undefined } }, (error, stdout, stderr) => {
			const line = stdout.split('\n').find((l) => l.startsWith('TRIPS '));
			if (line) resolve(JSON.parse(line.slice(6)));
			else reject(error ?? new Error(stderr));
		});
	});
}

// The featured video is another one every 6 hours: its own channel is asked for, whichever it is
const LIMITS: { path: string; cold: number; warm: number; full: (body: any) => boolean }[] = [
	{ path: '/api/videos/v7', cold: 3, warm: 2, full: (b) => b.channelName === 'Channel 1' && b.playUrl.includes('bcdn_token=') && b.channelSite.primaryHost === 'c1.sites.test' },
	{ path: '/api/sites/by-channel/c0', cold: 3, warm: 1, full: (b) => JSON.stringify(b).includes('c0.sites.test') },
	{ path: '/api/discovery/featured?surface=home&language=en', cold: 5, warm: 2, full: (b) => b.data.channelName === `Channel ${Number(b.data.id.slice(1)) % 6}` && b.data.playUrl.includes('bcdn_token=') && !('channelSite' in b.data) },
	{ path: '/api/discovery/home?limit=12&language=en', cold: 7, warm: 4, full: (b) => b.data.rails.length > 0 },
	{ path: '/api/shorts?limit=12', cold: 5, warm: 3, full: (b) => b.items.length > 0 && b.items.every((v: any) => v.channelName.startsWith('Channel ')) },
	{ path: '/api/videos', cold: 5, warm: 3, full: (b) => b.data.length > 0 && !b.data.some((v: object) => 'channelSite' in v) },
];

describe('waits for storage per request', { concurrency: 3 }, () => {
	for (const { path, cold, warm, full } of LIMITS) {
		it(`${path}: at most ${cold} in a fresh isolate, ${warm} after that`, async () => {
			const [first, again] = await trips(path);
			for (const [name, run, limit] of [['fresh', first, cold], ['warm', again, warm]] as const) {
				assert.equal(run.status, 200);
				assert.ok(full(run.body), `a full answer, not an empty one: ${JSON.stringify(run.body).slice(0, 400)}`);
				assert.ok(run.rounds <= limit, `${name}: ${run.rounds} waits, at most ${limit}\n${run.steps.map((s, i) => `${i + 1}. ${s.join(' | ')}`).join('\n')}`);
				if (process.env.SHOW_TRIPS) console.log(name, path, run.rounds, run.steps.flat().length, `\n${run.steps.map((s, i) => `${i + 1}. ${s.join(' | ').slice(0, 260)}`).join('\n')}`);
			}
		});
	}

	it("reads a guest's first 16 candidates for the answer and the others once it is complete", async () => {
		const [fresh] = await trips('/api/discovery/featured?surface=home&language=en', 60);
		assert.ok(fresh.rounds <= 5, `${fresh.rounds} waits with a slow signing`);
		const records = (steps: string[]) => steps.filter((step) => /^videos\.get v\d+$/.test(step));
		const waitedFor = records(fresh.steps.flat());
		const later = records(fresh.later);
		assert.equal(waitedFor.length, 16, fresh.steps.flat().join('\n'));
		assert.ok(later.length >= 30, `the others are read too: ${later.length}`);
		assert.deepEqual(later.filter((read) => waitedFor.includes(read)), []);
	});

	it('reads nothing more of a video that the caller may not open', async () => {
		for (const run of await trips('/api/videos/hidden')) {
			assert.equal(run.status, 404);
			const read = run.steps.flat();
			assert.ok(read.includes('videos.get hidden'));
			assert.deepEqual(read.filter((step) => /collaborations k|^subtitles|^channels\.get/.test(step)), []);
		}
	});
});

describe('the count itself', () => {
	/** Web Crypto that answers late, as on a machine under load. */
	async function withSlowCrypto<T>(run: () => Promise<T>): Promise<T> {
		const subtle = crypto.subtle as any;
		const native = subtle.digest;
		subtle.digest = async (...args: unknown[]) => {
			await new Promise((resolve) => setTimeout(resolve, 80));
			return native.apply(subtle, args);
		};
		try { return await run(); } finally { delete subtle.digest; }
	}
	const bucket = { get: async (key: string) => key };
	const digest = () => crypto.subtle.digest('SHA-256', new Uint8Array(1));

	it('leaves out a read that the answer does not wait for, however long the signing takes', async () => {
		const trips = new RoundTrips();
		const r2 = trips.bind('r2', bucket);
		const { result, steps, later } = await withSlowCrypto(() => trips.count(async () => {
			const answer = await r2.get('a');
			void r2.get('b').then(() => r2.get('c'));
			await digest();
			return answer;
		}));
		assert.equal(result, 'a');
		assert.deepEqual(steps, [['r2.get a']]);
		assert.deepEqual(later, ['r2.get b', 'r2.get c']);
	});

	it('counts the same read when the answer waits for it, or for another after it', async () => {
		const trips = new RoundTrips();
		const r2 = trips.bind('r2', bucket);
		const waits = await withSlowCrypto(() => trips.count(async () => { await r2.get('a'); await digest(); await r2.get('b'); }));
		assert.deepEqual(waits.steps, [['r2.get a'], ['r2.get b']]);
		const inFront = await withSlowCrypto(() => trips.count(async () => { void r2.get('b'); await digest(); await r2.get('a'); }));
		assert.deepEqual(inFront.steps, [['r2.get b', 'r2.get a']]);
		assert.deepEqual(inFront.later, []);
	});
});
