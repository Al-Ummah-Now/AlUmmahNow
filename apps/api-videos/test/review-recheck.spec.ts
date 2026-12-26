/**
 * Running a review's check again (lib/review/recheck.ts, docs/specs/VIDEO-REVIEW.md §3): which reviews are
 * taken, that a check still going or a person's decision is left alone, and that nothing is approved by it.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { VIDEO_REVIEW_SETTINGS_KEY, clearVideoReviewSettingsCache, type VideoReviewMode } from '@al-ummah/shared-types';
import { createReviewInternalRouter } from '../src/endpoints/review/reviewInternal';
import { MemoryBucket, MemoryQueue } from './helpers';

const MANIFEST = 'review/v1/rev/manifest.json';
const PROGRESS = 'review/v1/rev/progress-r1.json';
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const state = (status: string, extra: Record<string, unknown> = {}) => ({ status, reviewId: 'r1', timing: 'pre', since: ago(5), scanQueuedAt: ago(5), manifestKey: MANIFEST, ...extra });

beforeEach(() => clearVideoReviewSettingsCache());

/** R2 lists the folders under a prefix when asked with a delimiter. */
class MediaBucket extends MemoryBucket {
	override async list(opts: Parameters<MemoryBucket['list']>[0] & { delimiter?: string } = {}) {
		const listed = await super.list(opts);
		if (!opts.delimiter) return listed;
		const from = opts.prefix?.length ?? 0;
		const folders = listed.objects.filter((o) => o.key.includes(opts.delimiter!, from)).map((o) => o.key.slice(0, o.key.indexOf(opts.delimiter!, from) + 1));
		return { ...listed, objects: [], delimitedPrefixes: [...new Set(folders)] };
	}
}

function env(review: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}, mode: VideoReviewMode = 'enforce') {
	const global_settings = new MemoryBucket();
	global_settings.store.set(VIDEO_REVIEW_SETTINGS_KEY, JSON.stringify({ mode }));
	return {
		videos: new MemoryBucket({
			v1: { id: 'v1', title: 'Talk', userId: 'u1', isPublic: true, uploadStatus: 'ready', review, ...extra },
			'livestream:s1': { id: 's1', title: 'Live', userId: 'u1', review: { ...review, timing: 'post' } },
			v2: { id: 'v2', title: 'Dubbed', userId: 'u1', audioTracks: [{ id: 'tabc123', label: 'English', review }] },
		}),
		global_settings,
		MEDIA_PRIVATE: new MediaBucket(),
		MODERATION_QUEUE: new MemoryQueue() as MemoryQueue | { send(): Promise<never> },
		VIDEO_REVIEW_ALLOWED: 'true',
	};
}
type Env = ReturnType<typeof env>;
const sent = (e: Env) => (e.MODERATION_QUEUE as MemoryQueue).messages.map((m) => m.payload);
const ask = async (e: Env, body: Record<string, unknown> = {}, path = '/v1/scan') => {
	const res = await createReviewInternalRouter().request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reviewId: 'r1', ...body }) }, e as never);
	const json = (await res.json()) as { code?: string; problem?: string };
	return res.ok ? 'queued' : (json.problem ?? json.code);
};

describe('checking a recorded result again', () => {
	const recorded = (extra: Record<string, unknown> = {}, mode: VideoReviewMode = 'shadow') => env(undefined, { reviewShadow: { reviewId: 'r1', queuedAt: ago(400) }, ...extra }, mode);

	it('runs under the same id with the newest media, only records, and leaves the video alone', async () => {
		const e = recorded();
		await e.MEDIA_PRIVATE.put('review/v1/a/manifest.json', '{}');
		await e.MEDIA_PRIVATE.put('review/v1/b/manifest.json', '{}');
		await e.MEDIA_PRIVATE.put('review/v1/b/f1.jpg', 'x');
		e.MEDIA_PRIVATE.uploaded.set('review/v1/a/manifest.json', new Date(ago(9)));
		const { reviewShadow: _before, ...before } = e.videos.read('v1');
		assert.equal(await ask(e, { older: true }), 'queued');
		const [p] = sent(e);
		assert.deepEqual([p.reviewId, p.manifestKey, p.mode, p.trigger], ['r1', 'review/v1/b/manifest.json', 'shadow', 'upload']);
		const { reviewShadow, ...after } = e.videos.read('v1');
		assert.equal(reviewShadow.reviewId, 'r1');
		assert.deepEqual(after, before);
		assert.equal(await ask(e, { older: true }), 'still_going');
		assert.equal(sent(e).length, 1);
	});

	it('refuses what is not the current recorded result, has no media, or is no longer only recording', async () => {
		const cases: Array<[Env, string]> = [
			[recorded(), 'media_gone'],
			[recorded({ reviewShadow: { reviewId: 'r2', queuedAt: ago(400) } }), 'not_current'],
			[recorded({ review: state('approved') }), 'not_current'],
			[recorded({ csamTakedown: { at: ago(1) } }), 'not_current'],
			[recorded({}, 'enforce'), 'review_off'],
			[recorded({}, 'off'), 'review_off'],
		];
		for (const [i, [e, why]] of cases.entries()) {
			clearVideoReviewSettingsCache();
			if (i) await e.MEDIA_PRIVATE.put(MANIFEST, '{}');
			const before = e.videos.store.get('v1');
			assert.equal(await ask(e, { older: true }), why);
			assert.equal(e.videos.store.get('v1'), before);
			assert.equal(sent(e).length, 0);
		}
	});
});

describe('checking a review again', () => {
	it('a stopped check, also one that saved no steps, goes on under the same review, with its media', async () => {
		const e = env(state('checking'));
		assert.equal(await ask(e), 'queued');
		const [p] = sent(e);
		assert.deepEqual([p.reviewId, p.manifestKey, p.trigger, p.mode], ['r1', MANIFEST, 'upload', 'enforce']);
		assert.equal(e.videos.read('v1').review.status, 'checking');
		assert.equal(await ask(e), 'still_going', 'a second request finds it going');
		assert.equal(sent(e).length, 1);
	});

	it('a failed check goes back to checking, never to approved', async () => {
		const e = env(state('in_review', { holdCause: 'check_failed', scanQueuedAt: ago(0.2) }));
		assert.equal(await ask(e, { finished: true }), 'queued');
		const { review } = e.videos.read('v1');
		assert.equal(review.status, 'checking');
		assert.equal(review.reviewId, 'r1');
		assert.equal(review.holdCause, undefined);
		assert.equal(sent(e).length, 1);
	});

	it('is not started beside a check that is still going', async () => {
		assert.equal(await ask(env(state('checking', { scanQueuedAt: ago(0.5) }))), 'still_going');
		assert.equal(await ask(env(state('checking', { scanQueuedAt: ago(0.5) })), { finished: true }), 'still_going', 'its result has not arrived');
		const e = env(state('checking'));
		await e.MEDIA_PRIVATE.put(PROGRESS, '{}');
		assert.equal(await ask(e), 'still_going', 'it has just saved its steps');
		assert.equal(sent(e).length, 0);
		e.MEDIA_PRIVATE.uploaded.set(PROGRESS, new Date(ago(1)));
		assert.equal(await ask(e), 'queued');
	});

	it('leaves decided, newer, taken down and otherwise held reviews as they are', async () => {
		const cases: Array<[Env, string]> = [
			[env(state('approved', { decidedAt: ago(1) })), 'decided'],
			[env(state('rejected')), 'decided'],
			[env(state('appealed')), 'decided'],
			[env(state('checking', { reviewId: 'r2' })), 'not_current'],
			[env(state('checking'), { csamTakedown: { at: ago(1) } }), 'not_current'],
			[env(undefined), 'not_current'],
			[env(state('in_review', { holdCause: 'nsfw' })), 'other_reason'],
			[env(state('checking'), {}, 'shadow'), 'review_off'],
			[env(state('checking'), {}, 'off'), 'review_off'],
		];
		for (const [e, why] of cases) {
			clearVideoReviewSettingsCache();
			const before = e.videos.store.get('v1');
			assert.equal(await ask(e, { finished: true }), why);
			assert.equal(e.videos.store.get('v1'), before);
			assert.equal(sent(e).length, 0);
		}
		clearVideoReviewSettingsCache();
		assert.equal(await ask(env(state('checking')), {}, '/nope/scan'), 'not_found');
	});

	it('what is public stays public; an edited title is checked as text', async () => {
		const e = env(state('post_review', { timing: 'post' }));
		assert.equal(await ask(e, { textOnly: true }), 'queued');
		assert.equal(e.videos.read('v1').review.status, 'post_review');
		assert.equal(sent(e)[0].trigger, 'metadata_edit');
		const held = env(state('in_review', { holdCause: 'check_failed' }));
		assert.equal(await ask(held, { textOnly: true, finished: true }), 'queued');
		assert.equal(sent(held)[0].trigger, 'upload', 'a held video is cleared by a whole check only');
	});

	it('the check of an edited text runs again under its own id, and the video stays as it is', async () => {
		const edited = (extra: Record<string, unknown> = {}) => state('approved', { decidedAt: ago(9), edit: { reviewId: 'e1', of: 'r1', queuedAt: ago(5) }, ...extra });
		const e = env(edited());
		assert.equal(await ask(e, { reviewId: 'e1', textOnly: true }), 'queued');
		const [p] = sent(e);
		assert.deepEqual([p.reviewId, p.trigger, p.manifestKey, p.mode], ['e1', 'metadata_edit', undefined, 'enforce']);
		assert.match(p.metadataText, /Talk/);
		const { review } = e.videos.read('v1');
		assert.deepEqual([review.status, review.reviewId, review.edit.reviewId, review.edit.of, review.scanQueuedAt === review.edit.queuedAt], ['approved', 'r1', 'e1', 'r1', false]);
		assert.equal(await ask(e, { reviewId: 'e1', textOnly: true }), 'still_going');
		assert.equal(sent(e).length, 1);
		// One that failed is over, however short ago it was queued
		const failed = env(edited({ edit: { reviewId: 'e1', of: 'r1', queuedAt: ago(0.1) } }));
		assert.equal(await ask(failed, { reviewId: 'e1', textOnly: true, finished: true }), 'queued');
	});

	it('a replaced, taken over or taken down edited text is not checked again; a queue that refuses changes nothing', async () => {
		const edit = { reviewId: 'e2', of: 'r1', queuedAt: ago(5) };
		const cases: Array<[Env, string, string]> = [
			[env(state('approved', { edit })), 'e1', 'not_current'],
			[env(state('approved', { edit }), { csamTakedown: { at: ago(1) } }), 'e2', 'not_current'],
			// It holds the video: a person decides, on this one and not on the video's own
			[env(state('in_review', { reviewId: 'e2', holdCause: 'nsfw', edit })), 'e2', 'other_reason'],
			[env(state('in_review', { reviewId: 'e2', holdCause: 'nsfw', edit })), 'r1', 'not_current'],
			[env(state('rejected', { reviewId: 'e2', edit })), 'e2', 'decided'],
		];
		for (const [e, reviewId, why] of cases) {
			const before = e.videos.store.get('v1');
			assert.equal(await ask(e, { reviewId, textOnly: true, finished: true }), why);
			assert.equal(e.videos.store.get('v1'), before);
			assert.equal(sent(e).length, 0);
		}
		const down = env(state('approved', { edit }));
		const before = down.videos.read('v1').review;
		down.MODERATION_QUEUE = { send: async () => { throw new Error('down'); } };
		assert.equal(await ask(down, { reviewId: 'e2', textOnly: true }), 'not_queued');
		assert.deepEqual(down.videos.read('v1').review, before);
	});

	it('the changed name of an audio track: the same', async () => {
		const e = env(state('approved', { edit: { reviewId: 'e2', of: 'r1', queuedAt: ago(5) } }));
		const path = '/audio-track/v2/tabc123/scan';
		assert.equal(await ask(e, { reviewId: 'e1', textOnly: true }, path), 'not_current');
		assert.equal(await ask(e, { reviewId: 'e2', textOnly: true }, path), 'queued');
		const [p] = sent(e);
		assert.deepEqual([p.subject, p.trackId, p.reviewId, p.trigger, p.manifestKey], ['audio_track', 'tabc123', 'e2', 'metadata_edit', undefined]);
		assert.match(p.metadataText, /English/);
		const { review } = e.videos.read('v2').audioTracks[0];
		assert.deepEqual([review.status, review.reviewId, review.edit.reviewId], ['approved', 'r1', 'e2']);
		assert.equal(await ask(e, { reviewId: 'e2', textOnly: true }, path), 'still_going');
	});

	it('the queue refuses: the review is as before', async () => {
		const review = state('in_review', { holdCause: 'check_failed' });
		const e = env(review);
		e.MODERATION_QUEUE = { send: async () => { throw new Error('down'); } };
		assert.equal(await ask(e, { finished: true }), 'not_queued');
		assert.deepEqual(e.videos.read('v1').review, review);
	});

	it('recordings and audio tracks', async () => {
		const e = env(state('checking'));
		assert.equal(await ask(e, {}, '/livestream/s1/scan'), 'queued');
		assert.equal(await ask(e, {}, '/audio-track/v2/tabc123/scan'), 'queued');
		assert.deepEqual(sent(e).map((p) => [p.subject, p.videoId, p.trackId, p.reviewId, p.manifestKey]), [['livestream', 's1', undefined, 'r1', MANIFEST], ['audio_track', 'v2', 'tabc123', 'r1', MANIFEST]]);
		assert.equal(await ask(e, {}, '/audio-track/v2/tabc123/scan'), 'still_going');
	});

	it('a request without a review is refused', async () => {
		assert.equal(await ask(env(state('checking')), { reviewId: undefined }), 'invalid_request');
	});
});
