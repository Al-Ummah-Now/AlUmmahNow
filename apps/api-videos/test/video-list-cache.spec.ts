import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { syncSearchDocument } from '@al-ummah/shared-types';
import { TrendingGet } from '../src/endpoints/discovery/discovery';
import { VideosList } from '../src/endpoints/video/videoList';
import { announceAndRecordProcessingResult } from '../src/lib/notification-events';
import { applyReviewDecision, applyReviewOutcome } from '../src/lib/review/apply';
import { hideNow } from '../src/lib/csam/contain';
import { changesVideoList, videoListInvalidation } from '../src/lib/videoListCache';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

/**
 * The anonymous first page of GET /api/videos is cached on the edge; a delete
 * (or edit, hide, restore...) must drop it at once, not after the TTL: visitors
 * saw deleted videos and their browsers requested thumbnails that 404 (#1131).
 */

/** caches.default in memory (the Workers Cache API surface the edge cache uses) */
class MemoryCache {
	entries = new Map<string, string>();
	async match(url: string) {
		const body = this.entries.get(url);
		return body === undefined ? undefined : new Response(body);
	}
	async put(url: string, res: Response) {
		this.entries.set(url, await res.text());
	}
	async delete(url: string) {
		return this.entries.delete(url);
	}
}

const g = globalThis as unknown as { caches?: { default: MemoryCache } };

function app(videos: MemoryBucket) {
	return buildApp((r: any) => {
		r.use('*', videoListInvalidation);
		r.get('/api/videos', VideosList);
		// Stand-ins for the real handlers: they change the record and answer 200
		r.delete('/api/videos/:id', async (c: any) => {
			const id = c.req.param('id');
			const video = JSON.parse((await (await videos.get(id))!.text()) as string);
			await videos.put(id, JSON.stringify({ ...video, isDeleted: true }));
			return c.json({ success: true });
		});
		r.post('/api/videos/:id/views', async (c: any) => c.json({ success: true }));
	}, null);
}

async function listedIds(a: ReturnType<typeof app>, env: unknown): Promise<string[]> {
	const res = await a.request('/api/videos?limit=10', {}, env as never);
	assert.equal(res.status, 200);
	return ((await res.json()) as { data: Array<{ id: string }> }).data.map((v) => v.id).sort();
}

describe('GET /api/videos first page: dropped from the cache when the list changes', () => {
	let saved: typeof g.caches;
	beforeEach(() => {
		saved = g.caches;
		g.caches = { default: new MemoryCache() };
	});
	afterEach(() => {
		g.caches = saved;
	});

	function setup() {
		const videos = new MemoryBucket({
			a1: videoFixture({ id: 'a1', dateCreated: '2026-11-01T00:00:00.000Z' }),
			a2: videoFixture({ id: 'a2', dateCreated: '2026-11-02T00:00:00.000Z' }),
		});
		return { videos, env: { videos, channels: new MemoryBucket() } };
	}

	it('serves the cached first page while nothing that lists it changed', async () => {
		const { videos, env } = setup();
		const a = app(videos);
		assert.deepEqual(await listedIds(a, env), ['a1', 'a2']);
		// Changed behind the API's back (no list-changing request): the cached page is still served
		await videos.put('a2', JSON.stringify(videoFixture({ id: 'a2', isDeleted: true })));
		assert.equal((await a.request('/api/videos/a1/views', { method: 'POST' }, env as never)).status, 200);
		assert.deepEqual(await listedIds(a, env), ['a1', 'a2']);
	});

	it('a change that arrives on another host still drops the public first page', async () => {
		// Visitors list on the public host; the admin API (service binding) and the local stack's
		// worker-to-worker calls reach the API on other hosts. The bump must not depend on the host.
		const { videos, env } = setup();
		const a = app(videos);
		const publicList = async () => {
			const res = await a.request('https://videos.api.example.test/api/videos?limit=10', {}, env as never);
			return ((await res.json()) as { data: Array<{ id: string }> }).data.map((v) => v.id).sort();
		};
		assert.deepEqual(await publicList(), ['a1', 'a2']);
		const del = await a.request('https://videos.internal/api/videos/a2', { method: 'DELETE' }, env as never);
		assert.equal(del.status, 200);
		assert.deepEqual(await publicList(), ['a1']);
	});

	it('a deleted video is gone from the next anonymous first page', async () => {
		const { videos, env } = setup();
		const a = app(videos);
		assert.deepEqual(await listedIds(a, env), ['a1', 'a2']);
		assert.equal((await a.request('/api/videos/a2', { method: 'DELETE' }, env as never)).status, 200);
		assert.deepEqual(await listedIds(a, env), ['a1']);
	});

	it('a newly encoded video that turns ready drops the cached first page at once (76-channel-name-locale flake)', async () => {
		const seed = videoFixture({ id: 'seed1', dateCreated: '2026-11-01T00:00:00.000Z', uploadStatus: 'ready' });
		const pending = videoFixture({
			id: 'new1',
			channelId: 'ch-ar',
			dateCreated: '2026-11-02T00:00:00.000Z',
			uploadStatus: 'processing',
			titleLocalized: { en: 'Channel name lecture', ar: 'محاضرة اختبار الاسم' },
		});
		const videos = new MemoryBucket({ seed1: seed, new1: pending });
		const channels = new MemoryBucket({
			'ch-ar': { id: 'ch-ar', name: 'English Channel', nameLocalized: { en: 'English Channel', ar: 'قناة اختبار الاسم' } },
		});
		const env = { videos, channels };
		const a = app(videos);

		// First anonymous request while new1 is still processing caches only seed1
		assert.deepEqual(await listedIds(a, env), ['seed1']);

		// Encoding finishes -> video turns ready in R2 and announces processing result
		const ready = { ...pending, uploadStatus: 'ready' as const };
		await videos.put('new1', JSON.stringify(ready));
		await announceAndRecordProcessingResult(env as never, ready as never, 'ready');

		// Next anonymous request must miss the stale cache and include new1 with its localized channel name
		const res = await a.request('/api/videos?limit=10', {}, env as never);
		assert.equal(res.status, 200);
		const body = (await res.json()) as { data: Array<{ id: string; channelNameLocalized?: Record<string, string> }> };
		assert.deepEqual(body.data.map((v) => v.id).sort(), ['new1', 'seed1']);
		assert.equal(body.data.find((v) => v.id === 'new1')?.channelNameLocalized?.ar, 'قناة اختبار الاسم');
	});

	it('private, unlisted, draft, and scheduled videos turning ready keep the cached first page warm', async () => {
		const { videos, env } = setup();
		const a = app(videos);
		// Populate the cache with [a1, a2]
		assert.deepEqual(await listedIds(a, env), ['a1', 'a2']);
		// Mutate a2 behind the API's back so any cache eviction is immediately observable
		await videos.put('a2', JSON.stringify(videoFixture({ id: 'a2', isDeleted: true })));

		const nonPublicVariants = [
			videoFixture({ id: 'priv1', isPublic: false, uploadStatus: 'ready' }),
			videoFixture({ id: 'unlisted1', isPublic: false, isUnlisted: true, uploadStatus: 'ready' }),
			videoFixture({ id: 'draft1', isPublic: true, isDraft: true, uploadStatus: 'ready' }),
			videoFixture({ id: 'sched1', isPublic: false, scheduledPublishStatus: 'scheduled', uploadStatus: 'ready' }),
			videoFixture({ id: 'review1', isPublic: true, uploadStatus: 'ready', review: { status: 'checking', reviewId: 'r1', timing: 'pre', since: '2026-11-01T00:00:00.000Z' } }),
		];
		for (const v of nonPublicVariants) {
			await videos.put(v.id, JSON.stringify(v));
			await announceAndRecordProcessingResult(env as never, v as never, 'ready');
		}

		// Cache must still be warm (serves the pre-mutation [a1, a2] snapshot)
		assert.deepEqual(await listedIds(a, env), ['a1', 'a2']);
	});

	it('review approval, NSFW auto-hold, and moderator rejection drop the cached first page immediately', async () => {
		const checking = videoFixture({
			id: 'rev1',
			channelId: 'ch1',
			dateCreated: '2026-11-03T00:00:00.000Z',
			review: { status: 'checking', reviewId: 'r-approve', timing: 'pre', since: '2026-11-03T00:00:00.000Z' },
		});
		const postReview = videoFixture({
			id: 'rev2',
			channelId: 'ch1',
			dateCreated: '2026-11-04T00:00:00.000Z',
			review: { status: 'post_review', reviewId: 'r-hold', timing: 'post', since: '2026-11-04T00:00:00.000Z' },
		});
		const postReviewReject = videoFixture({
			id: 'rev3',
			channelId: 'ch1',
			dateCreated: '2026-11-05T00:00:00.000Z',
			review: { status: 'post_review', reviewId: 'r-reject', timing: 'post', since: '2026-11-05T00:00:00.000Z' },
		});
		const videos = new MemoryBucket({ rev1: checking, rev2: postReview, rev3: postReviewReject });
		const channels = new MemoryBucket({ ch1: { id: 'ch1', name: 'Channel 1' } });
		const env = { videos, channels, queue: new MemoryQueue(), MODERATION_QUEUE: new MemoryQueue() };
		const a = app(videos);

		// Initially rev2 and rev3 are publicly visible; rev1 is held in checking
		assert.deepEqual(await listedIds(a, env), ['rev2', 'rev3']);

		// 1. Automated approval makes rev1 public -> cache drops immediately
		const approved = await applyReviewOutcome(env as never, 'rev1', {
			reviewId: 'r-approve',
			mode: 'enforce',
			timing: 'pre',
			routing: { route: 'approve', risk: 0.05, nsfw: false, escalate: false },
			findingsCount: 0,
			checkedAt: new Date().toISOString(),
		});
		assert.equal(approved.applied, true);
		assert.deepEqual(await listedIds(a, env), ['rev1', 'rev2', 'rev3']);

		// 2. Automated NSFW hold pulls rev2 back from public -> cache drops immediately
		const held = await applyReviewOutcome(env as never, 'rev2', {
			reviewId: 'r-hold',
			mode: 'enforce',
			timing: 'post',
			routing: { route: 'hold', risk: 0.9, nsfw: true, escalate: false, holdCause: 'nsfw' },
			findingsCount: 1,
			checkedAt: new Date().toISOString(),
		});
		assert.equal(held.applied, true);
		assert.deepEqual(await listedIds(a, env), ['rev1', 'rev3']);

		// 3. Moderator rejection hides rev3 -> cache drops immediately
		const rejected = await applyReviewDecision(env as never, 'rev3', {
			reviewId: 'r-reject',
			decision: 'reject',
			reviewerId: 'mod1',
			reasonCode: 'sexual',
			decidedAt: new Date().toISOString(),
		});
		assert.equal(rejected.applied, true);
		assert.deepEqual(await listedIds(a, env), ['rev1']);
	});

	it('CSAM takedown hides the video and drops the cached first page immediately', async () => {
		const { videos, env } = setup();
		const fullEnv = { ...env, queue: new MemoryQueue() };
		const a = app(videos);
		assert.deepEqual(await listedIds(a, fullEnv), ['a1', 'a2']);

		const res = await hideNow(fullEnv as never, 'case-csam-1', 'https://media.alummahnow.net/videos/a2/master.m3u8', {
			kind: 'video',
			videoId: 'a2',
		});
		assert.equal(res.hidden, true);
		assert.deepEqual(await listedIds(a, fullEnv), ['a1']);
	});
});

describe('GET /api/trending: dropped from the cache when the list changes (#1776)', () => {
	let saved: typeof g.caches;
	beforeEach(() => {
		saved = g.caches;
		g.caches = { default: new MemoryCache() };
	});
	afterEach(() => {
		g.caches = saved;
	});

	it('drops a deleted video from the cached trending list immediately', async () => {
		const db = new SqliteD1();
		const now = new Date().toISOString();
		const v1 = videoFixture({ id: 't1', title: 'Trending 1', dateCreated: now, views: 50 });
		const v2 = videoFixture({ id: 't2', title: 'Trending 2', dateCreated: now, views: 40 });
		const videos = new MemoryBucket({ t1: v1, t2: v2 });
		await syncSearchDocument(db as never, 'video', 't1', v1);
		await syncSearchDocument(db as never, 'video', 't2', v2);
		const env = { videos, channels: new MemoryBucket(), SEARCH_DB: db };

		const a = buildApp((r: any) => {
			r.use('*', videoListInvalidation);
			r.get('/api/trending', TrendingGet);
			r.delete('/api/videos/:id', async (c: any) => {
				const id = c.req.param('id');
				const record = JSON.parse((await (await videos.get(id))!.text()) as string);
				await videos.put(id, JSON.stringify({ ...record, isDeleted: true }));
				return c.json({ success: true });
			});
		}, null);

		const first = await a.request('/api/trending?period=week&limit=12', {}, env as never);
		assert.equal(first.status, 200);
		assert.equal(first.headers.get('X-Trending-Cache'), 'MISS');
		const firstIds = ((await first.json()) as { data: Array<{ id: string }> }).data.map((v) => v.id).sort();
		assert.deepEqual(firstIds, ['t1', 't2']);

		// Repeat before any change: served from edge cache
		const second = await a.request('/api/trending?period=week&limit=12', {}, env as never);
		assert.equal(second.headers.get('X-Trending-Cache'), 'HIT');

		// Delete t2 -> generation bumps -> next /api/trending misses and excludes t2
		assert.equal((await a.request('/api/videos/t2', { method: 'DELETE' }, env as never)).status, 200);
		const third = await a.request('/api/trending?period=week&limit=12', {}, env as never);
		assert.equal(third.status, 200);
		assert.equal(third.headers.get('X-Trending-Cache'), 'MISS');
		const thirdIds = ((await third.json()) as { data: Array<{ id: string }> }).data.map((v) => v.id).sort();
		assert.deepEqual(thirdIds, ['t1']);
	});
});

describe('changesVideoList', () => {
	it('matches the requests that change what the list shows', () => {
		for (const [method, path] of [
			['POST', '/api/videos'],
			['DELETE', '/api/videos/v1'],
			['PUT', '/api/videos/v1'],
			['DELETE', '/api/videos/v1/permanent'],
			['POST', '/api/videos/v1/restore'],
			['POST', '/api/videos/v1/thumbnail'],
			['POST', '/api/videos/v1/publish-now'],
			['PATCH', '/api/videos/v1/schedule'],
			['PATCH', '/api/videos/bulk'],
			['POST', '/api/videos/bulk-delete'],
			['POST', '/api/videos/bulk/undo'],
			['PUT', '/api/channels/c1'],
			['DELETE', '/api/channels/c1'],
			['DELETE', '/api/privacy/data'],
			['POST', '/api/moderation/actions'],
			['POST', '/internal/admin/videos/v1/unpublish'],
			['DELETE', '/internal/admin/deletions/video/v1'],
		]) {
			assert.equal(changesVideoList(method, path), true, `${method} ${path}`);
		}
	});

	it('leaves views, likes, comments, chapters, subtitles and reads alone', () => {
		for (const [method, path] of [
			['GET', '/api/videos/v1'],
			['GET', '/api/videos'],
			['POST', '/api/videos/v1/views'],
			['POST', '/api/videos/v1/likes'],
			['DELETE', '/api/videos/v1/likes'],
			['POST', '/api/videos/v1/comments'],
			['PUT', '/api/videos/v1/chapters'],
			['DELETE', '/api/videos/v1/subtitles/en'],
			['GET', '/internal/admin/videos'],
			['GET', '/api/channels/c1'],
			['POST', '/api/channels/c1/subscriptions'],
		]) {
			assert.equal(changesVideoList(method, path), false, `${method} ${path}`);
		}
	});
});
