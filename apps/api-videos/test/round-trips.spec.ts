/**
 * How many times each page's API answer waits for storage, one wait after another, in a fresh isolate and in one that
 * has answered before (docs/operations/page-speed.md). Counted, not timed. A higher number means that a read now waits
 * for another one: read it beside the others, or raise the number here on purpose.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';

const TRIPS = join(__dirname, 'round-trips-of.ts');

/** Each path in a process of its own: the copies an isolate keeps are module state. */
function trips(path: string): Promise<{ status: number; body: any; rounds: number; steps: string[][] }[]> {
	return new Promise((resolve, reject) => {
		execFile(process.execPath, [...process.execArgv.filter((arg) => !arg.startsWith('--test')), TRIPS, path], { maxBuffer: 1 << 24, env: { ...process.env, NODE_TEST_CONTEXT: undefined } }, (error, stdout, stderr) => {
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
	{ path: '/api/discovery/featured?surface=home&language=en', cold: 8, warm: 2, full: (b) => b.data.channelName === `Channel ${Number(b.data.id.slice(1)) % 6}` && b.data.playUrl.includes('bcdn_token=') && !('channelSite' in b.data) },
	{ path: '/api/discovery/home?limit=12&language=en', cold: 7, warm: 4, full: (b) => b.data.rails.length > 0 },
	{ path: '/api/videos', cold: 6, warm: 4, full: (b) => b.data.length > 0 && !b.data.some((v: object) => 'channelSite' in v) },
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

	it('reads nothing more of a video that the caller may not open', async () => {
		for (const run of await trips('/api/videos/hidden')) {
			assert.equal(run.status, 404);
			const read = run.steps.flat();
			assert.ok(read.includes('videos.get hidden'));
			assert.deepEqual(read.filter((step) => /collaborations k|^subtitles|^channels\.get/.test(step)), []);
		}
	});
});
