import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mediaFileToken, type VideoR2State } from '@al-ummah/shared-types';
import { thumbnailChoicesFor } from '../src/lib/media/thumbnail-choices';
import { signMediaFramesInText } from '../src/lib/media/frame-signing';

const id = '912859ed-e618-4d04-8438-874a74a251dd';
const rev = '123456abcdef';
const host = 'media.example.org';
const file = 'choice_1.jpg';
const files = [1, 2, 3, 4, 5].map((n) => `choice_${n}.jpg`);
const now = 1700000000;
const r2 = {
	status: 'ready', access: 'priv', rev,
	result: { thumbnailChoices: files },
} as VideoR2State;

test('lists file-scoped signed choices for a private R2-only video', async () => {
	const frames = await thumbnailChoicesFor({ MEDIA_PUBLIC_HOST: host, MEDIA_SIGN_KEY: 'key' }, { id, r2 }, now);
	assert.equal(frames.length, 5);
	const url = new URL(frames[0]!);
	const token = url.pathname.split('/')[2]!;
	const expires = Number(token.split('.')[0]!.slice(1));
	assert.equal(token, await mediaFileToken('key', id, rev, file, expires));
	assert.equal(url.pathname, `/priv/${token}/${id}/${rev}/${file}`);
});

test('re-signs a saved R2 choice without opening other media files', async () => {
	const stored = `https://${host}/priv/-/${id}/${rev}/${file}`;
	const next = JSON.parse(await signMediaFramesInText(JSON.stringify({ id, thumbnailUrl: stored }), host, 'key', now));
	assert.match(next.thumbnailUrl, /\/priv\/f[^/]+\//);
	assert.ok(next.thumbnailUrl.endsWith(`/${file}`));
});

test('uses the configured Bunny library and provider reference to list Bunny file URLs', async () => {
	const ref = '0d6e7a1c-3b5f-4e8a-9c2d-1f4b6a8e0c3d';
	const frames = await thumbnailChoicesFor({
		bunny_hostname: 'primary.b-cdn.net', BUNNY_LEGACY_HOSTNAME: 'legacy.b-cdn.net',
		bunny_stream_library_id: '1', BUNNY_LEGACY_LIBRARY_ID: '2', BUNNY_SIGN_URLS: 'true', BUNNY_LEGACY_TOKEN_KEY: 'key',
	}, { id, media: { providers: { bunny: { ref, status: 'ready', libraryId: 2, thumbnailCount: 7 } } } } as never, now);
	assert.equal(frames.length, 5, 'never more than THUMBNAIL_CHOICE_COUNT');
	assert.match(frames[0]!, new RegExp(`^https://legacy\\.b-cdn\\.net/${ref}/thumbnail_1\\.jpg\\?token=.*&expires=`));
});

// 2026-12-06: the stage release's thumbnail check found 404 frames on a 20 s short (Bunny made 2)
test('offers only the frames Bunny made (thumbnailCount), never a 404 frame', async () => {
	const ref = '0d6e7a1c-3b5f-4e8a-9c2d-1f4b6a8e0c3d';
	const env = { bunny_hostname: 'primary.b-cdn.net', bunny_stream_library_id: '1', MEDIA_PUBLIC_HOST: host, MEDIA_SIGN_KEY: 'key' };
	const video = (bunny: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id, media: { providers: { bunny: { ref, status: 'ready', libraryId: 1, ...bunny } } }, ...extra }) as never;
	const short = await thumbnailChoicesFor(env, video({ thumbnailCount: 2 }), now);
	assert.deepEqual(short, [1, 2].map((n) => `https://primary.b-cdn.net/${ref}/thumbnail_${n}.jpg`));
	// Count unknown (synced before it was kept): R2's own choices, which exist
	const withR2 = await thumbnailChoicesFor(env, video({}, { r2 }), now);
	assert.equal(withR2.length, 5);
	assert.ok(withR2.every((u) => u.startsWith(`https://${host}/priv/`)));
	// Count unknown, no R2 choices: only thumbnail_1, which every ready Bunny video has
	assert.deepEqual(await thumbnailChoicesFor(env, video({}), now), [`https://primary.b-cdn.net/${ref}/thumbnail_1.jpg`]);
	// Bunny made none: R2's choices, else nothing
	assert.equal((await thumbnailChoicesFor(env, video({ thumbnailCount: 0 }, { r2 }), now)).length, 5);
	assert.deepEqual(await thumbnailChoicesFor(env, video({ thumbnailCount: 0 }), now), []);
});

test('a legacy row (no media providers) with a custom thumbnail: only thumbnail_1 offered, its thumbnailUrl untouched', async () => {
	const legacy = { id, bunnyLibraryId: 1, playUrl: `https://primary.b-cdn.net/${id}/playlist.m3u8`, uploadStatus: 'ready', availableResolutions: ['720p'], thumbnailUrl: 'https://images.example.org/custom.jpg', thumbnailSource: 'custom' };
	const frames = await thumbnailChoicesFor({ bunny_hostname: 'primary.b-cdn.net', bunny_stream_library_id: '1' }, legacy as never, now);
	assert.ok(frames.length <= 1);
	if (frames.length) assert.equal(frames[0], `https://primary.b-cdn.net/${id}/thumbnail_1.jpg`);
	assert.equal(legacy.thumbnailUrl, 'https://images.example.org/custom.jpg');
});

test('backfill queues once, ignores stale reports and preserves the hand-set thumbnail', async () => {
	const { MemoryBucket, MemoryQueue } = await import('./helpers');
	const { applyThumbnailChoicesReport, queueThumbnailChoices, readThumbnailChoicesStatus } = await import('../src/lib/media/thumbnail-choices-backfill');
	const bucket = new MemoryBucket();
	const queue = new MemoryQueue();
	const thumbnailUrl = 'https://images.example.org/hand-set.jpg';
	const record = { id, thumbnailUrl, thumbnailSource: 'selected', r2: {
		...r2, result: { durationSeconds: 50, rungs: [{ name: '360p' }] },
	} };
	await bucket.put(id, JSON.stringify(record));
	const env = { videos: bucket, TRANSCODE_QUEUE: queue } as never;
	assert.equal(await queueThumbnailChoices(env, id), 'queued');
	assert.equal(await queueThumbnailChoices(env, id), 'queued');
	assert.equal(queue.messages.length, 1);
	const job = queue.messages[0] as import('@al-ummah/shared-types').ThumbnailChoicesJob;
	await applyThumbnailChoicesReport(env, { job: { ...job, jobId: '0'.repeat(32) }, files });
	let stored = await (await bucket.get(id))!.json<typeof record>();
	assert.deepEqual(stored.r2.result, record.r2.result);
	await applyThumbnailChoicesReport(env, { job, error: 'No frame could be decoded' });
	assert.deepEqual(await readThumbnailChoicesStatus(env, id), { status: 'failed', error: 'No frame could be decoded' });
	assert.equal(await queueThumbnailChoices(env, id), 'queued');
	const retry = queue.messages[1] as import('@al-ummah/shared-types').ThumbnailChoicesJob;
	assert.notEqual(retry.jobId, job.jobId);
	assert.equal(await applyThumbnailChoicesReport(env, { job, files }), false);
	await applyThumbnailChoicesReport(env, { job: retry, files });
	stored = await (await bucket.get(id))!.json<typeof record>();
	assert.equal(stored.thumbnailUrl, thumbnailUrl);
	assert.equal(stored.thumbnailSource, 'selected');
	assert.deepEqual((stored.r2.result as { thumbnailChoices?: string[] }).thumbnailChoices, files);
	assert.equal(await queueThumbnailChoices(env, id), 'ready');
	assert.equal(queue.messages.length, 2);
});

test('saving an R2 choice pins its bytes and reopens it without the rendition token', async () => {
	const { pinThumbnailChoice, selectedThumbnailChoice } = await import('../src/lib/media/thumbnail-choices');
	const video = { id, r2 };
	const source = `priv/${id}/${rev}/${file}`;
	const objects = new Map([[source, new TextEncoder().encode('jpeg').buffer]]);
	const media = {
		async get(key: string) {
			const bytes = objects.get(key);
			return bytes ? { arrayBuffer: async () => bytes } : null;
		},
		async put(key: string, bytes: ArrayBuffer) {
			objects.set(key, bytes);
			return { key };
		},
	};
	const env = { MEDIA_PUBLIC_HOST: host, MEDIA_PRIVATE: media as never };
	const signed = (await thumbnailChoicesFor({ MEDIA_PUBLIC_HOST: host, MEDIA_SIGN_KEY: 'key' }, video))[0]!;
	const pinned = await pinThumbnailChoice(env, video, signed);
	assert.match(pinned!, /^https:\/\/media\.example\.org\/priv\/-\/[^/]+\/cs[0-9a-f]{30}\/choice_1\.jpg$/);
	assert.equal(await selectedThumbnailChoice({ ...video, thumbnailSource: 'selected', thumbnailUrl: pinned! }), 1);
	objects.delete(source);
	const key = new URL(pinned!).pathname.slice(1).replace('priv/-/', 'priv/');
	assert.equal(new TextDecoder().decode(objects.get(key)), 'jpeg');
	assert.equal(await pinThumbnailChoice(env, video, signed.replace(rev, 'zzzzzzzz')), null);
});
