/**
 * Which version of a video plays while women are blurred (wiki AUN-BLUR-WOMEN). The rule under every
 * test: a doubt gives more blur, never the clear version.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blurPlay, blurView, mayShowClear } from '@al-ummah/shared-types';

const CLEAR = 'aaaaaaaa11111111';
const VEIL = { rev: 'bbbbbbbb22222222', access: 'pub' as const };
const BLURRED = { rev: 'cccccccc33333333', access: 'pub' as const };
const video = (womenBlur?: unknown, more: Record<string, unknown> = {}) => ({
	isPublic: true,
	r2: { status: 'ready', rev: CLEAR, access: 'pub' as const },
	womenBlur,
	...more,
}) as never;

test('no answer yet: the whole picture is blurred, and there is no switch', () => {
	const play = blurPlay(video({ of: CLEAR, veil: VEIL }));
	assert.deepEqual(play, { play: 'veil', rendition: VEIL });
	assert.equal(mayShowClear(play), false);
	assert.deepEqual(blurView(play), { state: 'all' });
});

test('a woman was found: the version with her blurred plays, and the switch is offered', () => {
	const play = blurPlay(video({ of: CLEAR, veil: VEIL, result: 'women', blurred: BLURRED }));
	assert.deepEqual(play, { play: 'blurred', rendition: BLURRED });
	assert.equal(mayShowClear(play), true);
	assert.deepEqual(blurView(play), { state: 'women' });
});

test('no woman: the clear version plays with no switch', () => {
	const play = blurPlay(video({ of: CLEAR, veil: VEIL, result: 'none' }));
	assert.deepEqual(play, { play: 'clear' });
	assert.equal(mayShowClear(play), false);
	assert.equal(blurView(play), undefined);
});

test('a woman was found but her blurred version is not there: the whole picture stays blurred', () => {
	assert.deepEqual(blurPlay(video({ of: CLEAR, veil: VEIL, result: 'women' })), { play: 'veil', rendition: VEIL });
});

test('an answer about another file or encode does not count', () => {
	for (const result of ['none', 'women']) {
	  assert.deepEqual(blurPlay(video({ of: 'dddddddd44444444', veil: VEIL, result, blurred: BLURRED })), { play: 'wait' }, result);
	}
});

test('a video never prepared, or a damaged record, never plays clear', () => {
	const damaged = [undefined, null, 'none', 7, [], {}, { result: 'none' }, { of: CLEAR }, { of: CLEAR, result: 'NONE' }, { of: CLEAR, result: 'women', blurred: { rev: '../x', access: 'pub' } }, { of: CLEAR, veil: { rev: VEIL.rev, access: 'open' } }];
	for (const womenBlur of damaged) {
	  const play = blurPlay(video(womenBlur));
	  assert.deepEqual(play, { play: 'wait' }, JSON.stringify(womenBlur));
	  assert.equal(mayShowClear(play), false);
	}
});

test('the clear version is never taken for a blurred one', () => {
	const same = { rev: CLEAR, access: 'pub' };
	assert.deepEqual(blurPlay(video({ of: CLEAR, result: 'women', blurred: same, veil: same })), { play: 'wait' });
});

test('a private video never plays a version from the public folder; its own private one plays', () => {
	const priv = { isPublic: false, r2: { status: 'ready', rev: CLEAR, access: 'priv' } };
	assert.deepEqual(blurPlay(video({ of: CLEAR, result: 'women', blurred: BLURRED, veil: VEIL }, priv)), { play: 'wait' });
	const own = { ...BLURRED, access: 'priv' };
	assert.deepEqual(blurPlay(video({ of: CLEAR, result: 'women', blurred: own }, priv)), { play: 'blurred', rendition: own });
});

test('a public video whose clear version was moved to the private folder keeps its public blurred one', () => {
	const moved = { r2: { status: 'ready', rev: CLEAR, access: 'priv' } };
	assert.deepEqual(blurPlay(video({ of: CLEAR, result: 'women', blurred: BLURRED }, moved)), { play: 'blurred', rendition: BLURRED });
});

test('no ready rendition: nothing plays', () => {
	assert.deepEqual(blurPlay(video({ of: CLEAR, result: 'none' }, { r2: { status: 'queued', rev: CLEAR, access: 'pub' } })), { play: 'wait' });
});
