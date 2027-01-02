/** The spending limit of blurring women in videos: what starts, what counts, and that every doubt counts as spent. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BLUR_MAX_SECONDS, blurLimit, containerCost, currentBudget, emptyBudget, reserveBlur, reserveBlurSpend, settleBlur, viewBudget, type BlurBudget } from '../src/blur-budget';

const T = Date.parse('2027-01-10T12:00:00Z');
const HOUR = 3600;
const $ = (dollars: number) => dollars * 1e6;
const left = (b: BlurBudget, now = T) => { const v = viewBudget(b, $(5), now); return v.spent + v.reserved; };
const ask = (b: BlurBudget, id: string, seconds = HOUR, now = T, kind: 'check' | 'women' | 'picture' = 'check', limit: number | null = $(5)) => reserveBlur(b, limit, id, kind, seconds, now);

describe('the spending limit', () => {
	it('an hour of a full container is about 40 cents', () => assert.equal(containerCost(HOUR), 401_040));

	it('reserves before a start, refuses what would pass the limit, and frees what was not used', () => {
		let b = emptyBudget(T);
		let granted = 0;
		for (let i = 0; i < 20; i++) {
			const r = ask(b, `t${i}`);
			b = r.state;
			if (r.answer.granted) granted++;
			else assert.equal(r.answer.reason, 'limit');
			assert.ok(left(b) <= 3.5, 'checks leave 30% for the others');
		}
		assert.equal(granted, 8, 'eight hours are $3.21; the ninth would pass $3.50');
		assert.ok(viewBudget(b, $(5), T).reachedAt);
		b = settleBlur(b, 't0', 600, T);
		const again = ask(b, 'next', HOUR);
		assert.equal(again.answer.granted, true);
		assert.equal(ask(again.state, 'women', HOUR, T, 'women').answer.granted, true, 'the blurred versions can use the rest');
		assert.equal(ask(again.state, 'pictures', HOUR, T, 'picture').answer.granted, true, 'and so can the pictures people upload');
	});

	it('each kind stops at its part of the total, whoever spent it: checks 70%, pictures 85%, the whole-picture blur 100%', () => {
		for (const [kind, hours] of [['check', 8], ['picture', 10], ['women', 12]] as const) {
			for (const spender of ['check', 'picture', 'women'] as const) {
				let b = emptyBudget(T);
				for (let i = 0; i < hours - 1; i++) b = settleBlur(ask(b, `${i}`, HOUR, T, i < 5 ? spender : 'women').state, `${i}`, HOUR, T);
				const last = ask(b, 'last', HOUR, T, kind);
				assert.equal(last.answer.granted, true, `${kind} ${hours}`);
				assert.deepEqual(ask(last.state, 'more', HOUR, T, kind).answer, { granted: false, reason: 'limit' }, `${kind} ${hours + 1}`);
			}
		}
		assert.deepEqual(ask(emptyBudget(T), 'x', HOUR, T, 'toString' as never).answer, { granted: false, reason: 'bad_request' });
	});

	it('counts every try: a retry reserves again, and the same reservation is never given twice', () => {
		let b = ask(emptyBudget(T), 'video:1').state;
		assert.deepEqual(ask(b, 'video:1').answer, { granted: false, reason: 'already_reserved' });
		b = settleBlur(b, 'video:1', HOUR, T);
		b = ask(b, 'video:2').state;
		assert.equal(left(b), 2 * 0.40104);
	});

	it('a try that ran longer than it said is counted as it ran; a time that is no number counts in full', () => {
		const b = ask(emptyBudget(T), 'a').state;
		assert.equal(left(settleBlur(b, 'a', 2 * HOUR, T)), 2 * 0.40104);
		for (const odd of [NaN, -1, Infinity, undefined, null, '5']) assert.equal(left(settleBlur(b, 'a', odd as number, T)), 0.40104, String(odd));
		assert.equal(left(settleBlur(b, 'unknown', HOUR, T)), 2 * 0.40104, 'what nobody reserved was paid for too');
	});

	it('a lost try stays counted, and a new month starts at nothing but what still runs', () => {
		const b = ask(emptyBudget(T), 'lost').state;
		const later = T + BLUR_MAX_SECONDS * 1000 + 1;
		assert.equal(viewBudget(b, $(5), later).spent, 0.40104);
		assert.equal(Object.keys(currentBudget(b, later).open).length, 0);
		const eve = Date.parse('2027-01-31T23:30:00Z');
		let x = settleBlur(ask(emptyBudget(eve), 'done', HOUR, eve).state, 'done', HOUR, eve);
		x = ask(x, 'running', HOUR, eve).state;
		x = { ...x, reachedAt: eve };
		const feb = viewBudget(x, $(5), eve + HOUR * 1000);
		assert.deepEqual(feb, { month: '2027-02', limit: 5, spent: 0, reserved: 0.40104, reachedAt: null });
		assert.equal(viewBudget(x, $(5), eve + 2 * BLUR_MAX_SECONDS * 1000).spent, 0, 'lost in January: January paid for it');
	});

	it('starts nothing without a readable limit, or for a time that makes no sense', () => {
		for (const cents of [undefined, '', '-5', '5.5', 'x', '30000']) assert.equal(blurLimit(cents), null, String(cents));
		assert.equal(blurLimit('600'), $(6));
		assert.deepEqual(ask(emptyBudget(T), 'a', HOUR, T, 'check', null).answer, { granted: false, reason: 'unreadable' });
		for (const seconds of [0, -1, NaN, Infinity, BLUR_MAX_SECONDS + 1]) assert.deepEqual(ask(emptyBudget(T), 'a', seconds).answer, { granted: false, reason: 'bad_request' });
		assert.equal(ask(emptyBudget(T), 'a', 1, T, 'women', blurLimit('0')).answer.granted, false);
	});

	it('an answer that does not come is a refusal', async () => {
		const env = { TRANSCODE_SLOTS: { idFromName: (n: string) => n, get: () => ({ reserveBlur: async () => { throw new Error('away'); } }) } };
		assert.deepEqual(await reserveBlurSpend(env as never, 'a', 'check', HOUR), { granted: false, reason: 'unreadable' });
	});
});
