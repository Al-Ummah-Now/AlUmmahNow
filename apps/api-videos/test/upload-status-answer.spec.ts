/** GET /api/videos/:id/upload-status is its owner's alone. */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { VideoUploadStatus } from '../src/endpoints/video/videoUploadStatus';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import { TOO_LONG_REASON } from '@al-ummah/shared-types';

describe('upload status', () => {
	it('is kept by no cache', async () => {
		const video = { ...videoFixture({ id: 'v1', userId: 'owner', channelId: 'ch' }), uploadStatus: 'processing', bunnyId: null };
		const env = { videos: new MemoryBucket({ v1: video }), channels: new MemoryBucket({ ch: { id: 'ch', userId: 'owner', name: 'Channel', members: [] } }), queue: new MemoryQueue(), SEARCH_DB: new SqliteD1() };
		const res = await buildApp((r) => r.get('/api/videos/:id/upload-status', VideoUploadStatus), { userId: 'owner' }).request('/api/videos/v1/upload-status', {}, env as never);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
	});

	describe('refused as longer than the plan allows (#1429)', () => {
		const realFetch = globalThis.fetch;
		afterEach(() => {
			globalThis.fetch = realFetch;
		});
		const FINISHED = { guid: 'bunny-guid', status: 4, encodeProgress: 100, availableResolutions: '360p,720p', length: 125, storageSize: 1000 };
		async function envFor(video: Record<string, unknown>) {
			const d1 = new SqliteD1();
			await saveTier(d1 as never, 'short', { name: 'Short', perHour: 20, perDay: 50, maxConcurrent: 5, maxChannels: 1, maxDurationMinutes: 1 }, 'test', { create: true });
			await assignTier(d1 as never, 'owner', 'short', 'test');
			const record = { ...videoFixture({ id: 'v1', userId: 'owner', channelId: 'ch' }), ...video };
			return {
				videos: new MemoryBucket({ v1: record }),
				channels: new MemoryBucket({ ch: { id: 'ch', userId: 'owner', name: 'Channel', members: [] } }),
				global_settings: new MemoryBucket(),
				queue: new MemoryQueue(),
				PROCESSING_CHECK_QUEUE: new MemoryQueue(),
				SEARCH_DB: d1,
				'bunny-stream-key': 'key',
				bunny_stream_library_id: '400189',
				bunny_hostname: 'vz-215a1ffd-a5a.b-cdn.net',
			};
		}
		const ask = (env: unknown) => buildApp((r) => r.get('/api/videos/:id/upload-status', VideoUploadStatus), { userId: 'owner' }).request('/api/videos/v1/upload-status', {}, env as never);

		it('a refused video answers failed with no progress, and Bunny is not asked', async () => {
			let asked = 0;
			globalThis.fetch = (async () => {
				asked++;
				return new Response(JSON.stringify(FINISHED), { status: 200 });
			}) as typeof fetch;
			const env = await envFor({
				uploadStatus: 'failed',
				processingIssue: { kind: 'encode_failed', reason: TOO_LONG_REASON, at: '2026-12-08T10:00:00.000Z', code: 'too_long' },
				media: { providers: { bunny: { ref: 'bunny-guid', status: 'processing' } } },
			});
			const body = (await (await ask(env)).json()) as any;
			const answer = body.result ?? body;
			assert.deepEqual([answer.status, answer.progress], ['failed', 0]);
			assert.equal(asked, 0);
		});

		it('Bunny\'s length refuses it during the poll: failed, not the ready Bunny reports', async () => {
			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes('/videos/')) return new Response(JSON.stringify(FINISHED), { status: 200 });
				return new Response(null, { status: 200 });
			}) as typeof fetch;
			const env = await envFor({ uploadStatus: 'processing', media: { providers: { bunny: { ref: 'bunny-guid', status: 'processing' } } } });
			const body = (await (await ask(env)).json()) as any;
			const answer = body.result ?? body;
			assert.deepEqual([answer.status, answer.progress], ['failed', 0]);
			const v = env.videos.read('v1');
			assert.deepEqual([v.uploadStatus, v.processingIssue?.code], ['failed', 'too_long']);
		});
	});
});

