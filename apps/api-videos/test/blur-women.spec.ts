/**
 * Which version of a video plays while women are blurred (wiki AUN-BLUR-WOMEN). The rule under every test: only a video
 * that has a version with its women blurred is changed, and then its clear version never plays by itself.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blurPlay, blurSummary, blurView, clearMayBePublic, mayShowClear } from '@al-ummah/shared-types';

const CLEAR = 'aaaaaaaa11111111';
const BLURRED = { rev: 'cccccccc33333333', access: 'pub' as const };
const WOMEN = { of: CLEAR, result: 'women', blurred: BLURRED };
const video = (womenBlur?: unknown, more: Record<string, unknown> = {}) => ({
	isPublic: true,
	r2: { status: 'ready', rev: CLEAR, access: 'pub' as const },
	womenBlur,
	...more,
}) as never;

test('a woman was found: the version with her blurred plays, and the switch is offered', () => {
	const play = blurPlay(video(WOMEN));
	assert.deepEqual(play, { play: 'blurred', rendition: BLURRED });
	assert.equal(mayShowClear(play), true);
	assert.deepEqual(blurView(play), { state: 'women' });
	assert.equal(clearMayBePublic({ womenBlur: WOMEN }), false);
});

test('not checked, a check that failed, no woman, or no blurred version yet: the video plays as it is, with no switch', () => {
	for (const womenBlur of [undefined, null, 'none', 7, [], {}, { of: CLEAR }, { of: CLEAR, result: 'none' }, { of: CLEAR, result: 'women' }, { of: CLEAR, result: 'none', blurred: BLURRED }, { of: 'dddddddd44444444', result: 'none' }]) {
		const play = blurPlay(video(womenBlur));
		assert.deepEqual(play, { play: 'clear' }, JSON.stringify(womenBlur));
		assert.equal(mayShowClear(play), false);
		assert.equal(blurView(play), undefined);
		assert.equal(blurSummary(video(womenBlur)), undefined);
		assert.equal(clearMayBePublic({ womenBlur }), true);
	}
	assert.deepEqual(blurPlay(video(undefined, { r2: { status: 'queued', rev: CLEAR, access: 'pub' } })), { play: 'clear' });
});

test('the same video from one encode to the next goes on with its blurred version', () => {
	const next = 'eeeeeeee55555555';
	const old = { rev: CLEAR, access: 'pub' };
	for (const r2 of [{ status: 'queued', rev: next, access: 'pub', previous: old }, { status: 'failed', rev: next, access: 'pub', previous: old }, { status: 'ready', rev: next, access: 'pub' }]) {
		assert.deepEqual(blurPlay(video(WOMEN, { r2 })), { play: 'blurred', rendition: BLURRED }, r2.status);
	}
});

test('a blurred version that can\'t be given out never makes the clear one play', () => {
	for (const blurred of ['x', {}, { rev: '../x', access: 'pub' }, { rev: BLURRED.rev, access: 'open' }, { rev: CLEAR, access: 'pub' }]) {
		const play = blurPlay(video({ ...WOMEN, blurred }));
		assert.deepEqual(play, { play: 'wait' }, JSON.stringify(blurred));
		assert.equal(mayShowClear(play), false);
	}
});

test('a private video never plays a version from the public folder; its own private one plays', () => {
	const priv = { isPublic: false, r2: { status: 'ready', rev: CLEAR, access: 'priv' } };
	assert.deepEqual(blurPlay(video(WOMEN, priv)), { play: 'wait' });
	const own = { ...BLURRED, access: 'priv' };
	assert.deepEqual(blurPlay(video({ ...WOMEN, blurred: own }, priv)), { play: 'blurred', rendition: own });
});

test('a public video whose clear version was moved to the private folder keeps its public blurred one', () => {
	assert.deepEqual(blurPlay(video(WOMEN, { r2: { status: 'ready', rev: CLEAR, access: 'priv' } })), { play: 'blurred', rendition: BLURRED });
});
