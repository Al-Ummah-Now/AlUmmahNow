/** The table of windows a long encode's containers share (src/split.ts). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { claimWindow, helperGone, helpersWanted, MAIN, openSplit, renewWindow, SPLIT_LEASE_MS, splitView, type SplitState, windowDone, windowFailed, windowLost } from '../src/split';

const T = 1_000_000;
const open = (n: number, prev?: SplitState, now = T) => openSplit(prev, { jobId: 'job-1', key: 'k', seconds: Array(n).fill(300) }, now);
let tokens = 0;
const claim = (s: SplitState, by: string, now = T) => {
	const out = claimWindow(s, by, `t${++tokens}`, now);
	return { ...out, window: 'window' in out.claim ? out.claim.window : null, take: 'take' in out.claim ? out.claim.take : '' };
};

const helper = { since: T, seen: T, token: 't' };

describe('windows on several containers', () => {
	it('gives every window to one container, the first to the main one', () => {
		let state = open(4);
		const got: Record<string, number[]> = { [MAIN]: [], h1: [], h2: [] };
		for (const by of ['h1', 'h2', MAIN, 'h1', MAIN]) {
			const c = claim(state, by);
			state = c.state;
			if (c.window !== null) got[by]!.push(c.window);
		}
		assert.deepEqual(got, { [MAIN]: [0], h1: [1, 3], h2: [2] });
	});

	it('has a helper begin a longer last window first, so that nobody waits for it at the end', () => {
		const long = openSplit(undefined, { jobId: 'job-1', key: 'k', seconds: [300, 300, 300, 300, 504] }, T);
		const first = claim(long, MAIN);
		assert.equal(first.window, 0);
		const second = claim(first.state, 'h1');
		assert.equal(second.window, 4);
		assert.equal(claim(second.state, 'h2').window, 1);
		assert.equal(claim(windowFailed(second.state, 4, second.take), 'h2').window, 1, 'one that only the main container may take is not a helper\'s');
	});

	it('gives a silent container\'s window to another, and the late one changes nothing', () => {
		const a = claim(claim(open(3), MAIN).state, 'h1');
		const kept = renewWindow(a.state, a.window!, a.take, 20, T + SPLIT_LEASE_MS - 1);
		assert.ok(kept.ok);
		assert.notEqual(claim(kept.state, 'h2', T + SPLIT_LEASE_MS + 1).window, a.window, 'heard from in time');
		const b = claim(a.state, 'h2', T + SPLIT_LEASE_MS);
		assert.equal(b.window, a.window);
		assert.equal(renewWindow(b.state, a.window!, a.take, 30, T + SPLIT_LEASE_MS).ok, false);
		assert.equal(windowDone(b.state, a.window!, a.take).ok, false);
		const done = windowDone(b.state, b.window!, b.take);
		assert.ok(done.ok);
		assert.equal(windowDone(done.state, b.window!, b.take).ok, false, 'once');
	});

	it('takes a finished window whose lease ran out but that nobody else has', () => {
		const a = claim(claim(open(3), MAIN).state, 'h1');
		const after = claim(a.state, MAIN, T + SPLIT_LEASE_MS);
		assert.equal(after.window, 0, 'every lease ran out; the first is the main one\'s');
		assert.ok(windowDone(after.state, a.window!, a.take).ok);
	});

	it('leaves a window a helper failed on, or saved wrongly, to the main container', () => {
		const a = claim(claim(open(3), MAIN).state, 'h1');
		const failed = windowFailed(a.state, a.window!, a.take);
		assert.equal(claim(failed, 'h2').window, 2);
		assert.equal(claim(failed, MAIN).window, 1);
		const lost = windowLost(windowDone(a.state, a.window!, a.take).state, a.window!);
		assert.equal(claim(lost, 'h2').window, 2);
		assert.equal(claim(lost, MAIN).window, 1);
		assert.equal(windowFailed(lost, a.window!, a.take), lost, 'only who has it can fail it');
	});

	it('loses only its own window when a helper goes', () => {
		let state = { ...open(4), helpers: { h1: helper, h2: helper } };
		for (const by of [MAIN, 'h1', 'h2']) state = claim(state, by).state as typeof state;
		const gone = helperGone(state, 'h1');
		assert.deepEqual(gone.windows.map((w) => w.state), ['taken', 'free', 'taken', 'free']);
		assert.deepEqual(Object.keys(gone.helpers), ['h2']);
	});

	it('goes on from what is done, and what helpers encode, when the main container begins again', () => {
		const a = claim(open(4), MAIN);
		const b = claim(a.state, 'h1');
		const c = claim(windowDone(b.state, 0, a.take).state, MAIN);
		const again = open(4, c.state, T + 5000);
		assert.deepEqual(again.windows.map((w) => w.state), ['done', 'taken', 'free', 'free']);
		assert.deepEqual(openSplit(c.state, { jobId: 'job-1', key: 'other', seconds: Array(4).fill(300) }, T).windows.map((w) => w.state), Array(4).fill('free'), 'another encode');
		assert.deepEqual(openSplit(c.state, { jobId: 'job-2', key: 'k', seconds: Array(4).fill(300) }, T).windows.map((w) => w.state), Array(4).fill('free'), 'another job');
	});

	it('asks for helpers only as long as there is work for them, never above the machines allowed', () => {
		assert.equal(helpersWanted(open(3), 8), 0);
		assert.equal(helpersWanted(open(4), 8), 1);
		assert.equal(helpersWanted(open(24), 8), 7);
		assert.equal(helpersWanted(open(288), 1), 0);
		assert.equal(helpersWanted({ ...open(24), helpers: { h1: helper, h2: helper } }, 4), 1);
	});

	it('says how far it is, on how many machines and how long it still takes', () => {
		const a = claim({ ...open(4), helpers: { h1: helper } }, MAIN);
		const b = claim(windowDone(a.state, 0, a.take).state, 'h1');
		const state = renewWindow(b.state, b.window!, b.take, 100, T + 1000).state;
		assert.deepEqual(splitView(state, T + 1000), { seconds: 400, done: 1, total: 4, machines: 2, secondsLeft: null });
		assert.equal(splitView(state, T + 100_000).secondsLeft, 200);
	});
});
