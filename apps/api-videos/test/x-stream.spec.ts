/**
 * X's twitter:player:stream (lib/media/x-stream.ts): GET /api/videos/:id/x-stream answers 302 to the
 * public R2 MP4, else to Bunny's MP4 fallback freshly signed, else queues the remux-only job once and
 * answers 404. A remux that gives up is an Errors item with Retry; the MP4 arriving closes it. The
 * backfill's views order queues the most viewed public videos first.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clearDeliverySettingsCache, applyMp4Event, retryMp4, mp4NeedsActionKey, MP4_RETRY_PATH } from '../src/lib/media/r2-delivery';
import { pickXStreamMp4, resolveXStream, queueXStreamRemux, xStreamCacheControl, X_STREAM_REMUX_EVERY_MS } from '../src/lib/media/x-stream';
import { mp4PageIds, parseViewsCursor, runMp4Page } from '../src/lib/media/mp4-backfill';
import { VideoXStream } from '../src/endpoints/video/xStream';
import { MemoryBucket, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const ID = '912859ed-e618-4d04-8438-874a74a251dd';
const BUNNY_HOST = 'vz-25839d05-80d.b-cdn.net';
const R2_HOST = 'media.qa.alummahnow.net';
const REV = 'abcdefgh12345678';
const MP4 = { file: 'video.mp4', rung: '480p', width: 854, height: 480, bytes: 5 };
const rung = (name: string, width: number, height: number) => ({ name, width, height, maxrate: 1, bandwidth: 1, bytes: 1, segments: 1 });
const r2 = (mp4?: typeof MP4) => ({
	status: 'ready', jobId: 'j', rev: REV, access: 'pub', attempts: 1, queuedAt: 'x',
	result: { rungs: [rung('360p', 640, 360), rung('480p', 854, 480)], objects: 1, bytes: 1, durationSeconds: 60, source: {}, timings: {}, thumbnail: 'thumb.jpg', ...(mp4 ? { mp4 } : {}) },
});
/** 2026-11-12T10:20:00Z */
const NOW = Date.UTC(2026, 10, 12, 10, 20) / 1000;

class Queue {
	sent: unknown[] = [];
	async send(body: unknown) {
		this.sent.push(body);
	}
}

function video(over: Record<string, unknown> = {}) {
	return videoFixture({
		id: ID, title: 'A talk', userId: 'usr_creator', channelId: 'ch1', uploadStatus: 'ready', duration: 600, width: 1280, height: 720,
		availableResolutions: ['240p', '360p', '480p', '720p', '1080p'],
		playUrl: `https://${BUNNY_HOST}/${ID}/playlist.m3u8`, thumbnailUrl: `https://${BUNNY_HOST}/${ID}/thumbnail.jpg`,
		...over,
	});
}

function setup(videos: Record<string, unknown>) {
	clearDeliverySettingsCache();
	const env = {
		videos: new MemoryBucket(videos),
		channels: new MemoryBucket({ ch1: { id: 'ch1', name: 'Channel', handle: 'ch' } }),
		profiles: new MemoryBucket({ usr_creator: { id: 'usr_creator', email: 'creator@example.com' } }),
		global_settings: new MemoryBucket(),
		TRANSCODE_QUEUE: new Queue(),
		MEDIA_PUBLIC_HOST: R2_HOST,
		bunny_hostname: BUNNY_HOST,
		bunny_stream_library_id: '498994',
		BUNNY_SIGN_URLS: 'true',
		BUNNY_TOKEN_KEY: 'primary-key',
	};
	return env as typeof env & Record<string, any>;
}

describe('which file X gets', () => {
	it("Bunny's sharpest MP4 fallback (720p, then 480p, 360p, 240p); 360p when none is listed", () => {
		assert.equal(pickXStreamMp4(['240p', '360p', '480p', '720p', '1080p']), '720p');
		assert.equal(pickXStreamMp4('360p,480p'), '480p');
		assert.equal(pickXStreamMp4(['1080p']), '360p');
		assert.equal(pickXStreamMp4(null), '360p');
	});

	it('the public R2 MP4 first: stable, an hour of cache', async () => {
		const env = setup({});
		const target = await resolveXStream(env as never, video({ r2: r2(MP4) }) as never, NOW);
		assert.deepEqual(target, { kind: 'r2', url: `https://${R2_HOST}/pub/${ID}/${REV}/video.mp4` });
		assert.equal(xStreamCacheControl(target, NOW), 'public, max-age=3600');
	});

	it("else Bunny's MP4 fallback, signed with the library's directory token, five minutes of cache", async () => {
		const env = setup({});
		const target = await resolveXStream(env as never, video() as never, NOW);
		assert.equal(target.kind, 'bunny');
		if (target.kind !== 'bunny') return;
		// Parsed, not a regex built from the host name
		const signed = new URL(target.url);
		assert.equal(signed.origin, `https://${BUNNY_HOST}`);
		assert.match(signed.pathname, /^\/bcdn_token=[^&/]+&expires=\d+&token_path=[^/]+\//);
		assert.ok(signed.pathname.includes(`&expires=${target.expires}&`));
		assert.ok(signed.pathname.endsWith(`/${ID}/play_720p.mp4`));
		assert.ok(target.expires - NOW >= 6 * 3600, 'the signed URL outlives every cached answer');
		assert.equal(xStreamCacheControl(target, NOW), 'public, max-age=300');
	});

	it('an R2-only rendition without its MP4: nothing yet, the remux is due', async () => {
		const env = setup({});
		assert.deepEqual(await resolveXStream(env as never, video({ r2: r2(), bunnyRemoved: true }) as never, NOW), { kind: 'none', remux: true });
		assert.equal(xStreamCacheControl({ kind: 'none', remux: true }), 'public, max-age=60');
	});
});

describe('queueing the remux', () => {
	it('once per window per video, with a mark in global_settings', async () => {
		const env = setup({});
		const v = video({ r2: r2(), bunnyRemoved: true });
		const now = new Date(NOW * 1000);
		assert.equal(await queueXStreamRemux(env as never, v as never, now), true);
		assert.equal(await queueXStreamRemux(env as never, v as never, new Date(now.getTime() + 60_000)), false);
		assert.equal(env.TRANSCODE_QUEUE.sent.length, 1);
		assert.deepEqual((({ kind, videoId, rev, runId }) => ({ kind, videoId, rev, runId }))(env.TRANSCODE_QUEUE.sent[0] as Record<string, unknown>), { kind: 'mp4', videoId: ID, rev: REV, runId: 'x-stream' });
		assert.equal(await queueXStreamRemux(env as never, v as never, new Date(now.getTime() + X_STREAM_REMUX_EVERY_MS + 1)), true);
		assert.equal(env.TRANSCODE_QUEUE.sent.length, 2);
	});

	it('never for a video that has its MP4 or no ready rendition', async () => {
		const env = setup({});
		assert.equal(await queueXStreamRemux(env as never, video({ r2: r2(MP4) }) as never), false);
		assert.equal(await queueXStreamRemux(env as never, video() as never), false);
		assert.equal(env.TRANSCODE_QUEUE.sent.length, 0);
	});
});

describe('GET /api/videos/:id/x-stream', () => {
	const app = buildApp((r) => r.get('/api/videos/:id/x-stream', VideoXStream));
	const get = (env: unknown, id = ID) => app.request(`/api/videos/${id}/x-stream`, { method: 'GET', redirect: 'manual' }, env as never);

	it('302 to the public R2 MP4', async () => {
		const res = await get(setup({ [ID]: video({ r2: r2(MP4) }) }));
		assert.equal(res.status, 302);
		assert.equal(res.headers.get('location'), `https://${R2_HOST}/pub/${ID}/${REV}/video.mp4`);
		assert.equal(res.headers.get('cache-control'), 'public, max-age=3600');
	});

	it("302 to Bunny's signed MP4 for a Bunny-delivered video", async () => {
		const res = await get(setup({ [ID]: video() }));
		assert.equal(res.status, 302);
		assert.match(res.headers.get('location') ?? '', /\/play_720p\.mp4$/);
		assert.match(res.headers.get('cache-control') ?? '', /^public, max-age=\d+$/);
	});

	it('302 to Bunny meanwhile, and the remux queued, for a video whose R2 rendition has no MP4 yet', async () => {
		const env = setup({ [ID]: video({ r2: r2() }) });
		const res = await get(env);
		assert.equal(res.status, 302);
		assert.match(res.headers.get('location') ?? '', /\/play_720p\.mp4$/);
		assert.equal(env.TRANSCODE_QUEUE.sent.length, 1);
		// a Bunny-only video has nothing to remux
		const bunnyOnly = setup({ [ID]: video() });
		await get(bunnyOnly);
		assert.equal(bunnyOnly.TRANSCODE_QUEUE.sent.length, 0);
	});

	it('404 and the remux queued for an R2-only video without its MP4', async () => {
		const env = setup({ [ID]: video({ r2: r2(), bunnyRemoved: true }) });
		const res = await get(env);
		assert.equal(res.status, 404);
		assert.equal(res.headers.get('cache-control'), 'public, max-age=60');
		assert.equal(env.TRANSCODE_QUEUE.sent.length, 1);
	});

	for (const [label, over] of [
		['private', { isPublic: false }],
		['unlisted', { isPublic: false, isUnlisted: true }],
		['deleted', { isDeleted: true }],
		['processing', { uploadStatus: 'processing' }],
	] as const) {
		it(`404 for a ${label} video, nothing queued`, async () => {
			const env = setup({ [ID]: video({ ...over, r2: r2(), bunnyRemoved: true }) });
			const res = await get(env);
			assert.equal(res.status, 404);
			assert.equal(env.TRANSCODE_QUEUE.sent.length, 0);
		});
	}
});

describe('an MP4 the remux could not make', () => {
	const reporting = () => {
		const items: { kind: string; body: any }[] = [];
		const ERRORS_INGEST_URL = 'https://admin.example/internal/errors';
		const original = globalThis.fetch;
		globalThis.fetch = (async (url: string, init?: RequestInit) => {
			if (String(url).startsWith(ERRORS_INGEST_URL)) items.push({ kind: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
			return new Response('{}', { status: 200 });
		}) as typeof fetch;
		return { items, env: { ERRORS_INGEST_URL, INTERNAL_API_KEY: 'test-internal-key' }, restore: () => (globalThis.fetch = original) };
	};

	it('is an Errors item with Retry; the MP4 arriving closes it', async () => {
		const { items, env: errorsEnv, restore } = reporting();
		try {
			const env = { ...setup({ [ID]: video({ r2: r2(), bunnyRemoved: true }) }), ...errorsEnv };
			const waits: Promise<unknown>[] = [];
			const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p) };
			await applyMp4Event(env as never, { videoId: ID, jobId: 'j1', rev: REV, access: 'pub', type: 'failed', at: 't', error: 'ffmpeg exited 1' }, ctx as never);
			await Promise.all(waits);
			const opened = JSON.stringify(items);
			assert.ok(opened.includes(mp4NeedsActionKey(ID)));
			assert.ok(opened.includes(MP4_RETRY_PATH));
			items.length = 0;
			assert.deepEqual(await applyMp4Event(env as never, { videoId: ID, jobId: 'j2', rev: REV, access: 'pub', type: 'ready', at: 't', mp4: MP4 }, ctx as never), { applied: true });
			await Promise.all(waits);
			assert.ok(JSON.stringify(items).includes(mp4NeedsActionKey(ID)));
		} finally {
			restore();
		}
	});

	it('Retry queues the remux again; not when the MP4 is there or nothing is ready', async () => {
		const env = setup({ [ID]: video({ r2: r2(), bunnyRemoved: true }), done: video({ id: 'done', r2: r2(MP4) }), raw: video({ id: 'raw' }) });
		const queued = await retryMp4(env as never, ID);
		assert.equal(queued.queued, true);
		assert.equal(env.TRANSCODE_QUEUE.sent.length, 1);
		assert.deepEqual(await retryMp4(env as never, 'done'), { queued: false, why: 'already has an MP4' });
		assert.deepEqual(await retryMp4(env as never, 'raw'), { queued: false, why: 'no ready rendition' });
		assert.deepEqual(await retryMp4(env as never, 'gone'), { queued: false, why: 'video not found' });
	});
});

describe('the backfill, most viewed first', () => {
	async function db(rows: Array<[id: string, views: number, visible: number, status: string]>) {
		const d = new SqliteD1();
		let rowid = 0;
		for (const [id, views, visible, status] of rows) {
			await d.prepare("INSERT INTO media_jobs (video_id, job_id, status, access, attempts, queued_at, updated_at) VALUES (?, 'j', ?, 'pub', 1, 't', 't')").bind(id, status).run();
			d.db.prepare("INSERT INTO search_videos (rowid, id, visible, views, payload) VALUES (?, ?, ?, ?, '{}')").run(++rowid, id, visible, views);
		}
		return d;
	}

	it('pages public, ready videos by views, then id; skips hidden and unfinished ones', async () => {
		const d = await db([['a', 5, 1, 'ready'], ['b', 50, 1, 'ready'], ['c', 50, 1, 'ready'], ['d', 900, 0, 'ready'], ['e', 7, 1, 'transcoding'], ['f', 1, 1, 'ready']]);
		const one = await mp4PageIds(d as never, 'views', null, 2);
		assert.deepEqual(one, { ids: ['b', 'c'], nextCursor: '50:c' });
		const two = await mp4PageIds(d as never, 'views', one.nextCursor, 2);
		assert.deepEqual(two, { ids: ['a', 'f'], nextCursor: '1:f' });
		assert.deepEqual(await mp4PageIds(d as never, 'views', two.nextCursor, 2), { ids: [], nextCursor: null });
		// The default order is unchanged: every media_jobs row by id
		assert.deepEqual((await mp4PageIds(d as never, 'id', null, 10)).ids, ['a', 'b', 'c', 'd', 'e', 'f']);
	});

	it('reads its cursor strictly', () => {
		assert.deepEqual(parseViewsCursor('50:abc'), { views: 50, id: 'abc' });
		for (const bad of [null, '', 'abc', '-1:x', '1.5:x']) assert.equal(parseViewsCursor(bad), null);
	});

	it('queues the remux for the most viewed candidate first', async () => {
		const d = await db([['low', 3, 1, 'ready'], ['high', 300, 1, 'ready']]);
		const env = { ...setup({ low: video({ id: 'low', r2: r2() }), high: video({ id: 'high', r2: r2() }) }), SEARCH_DB: d };
		const page = await runMp4Page(env as never, { cursor: null, limit: 20, dryRun: false, runId: 'mp4-views-0001', order: 'views' });
		assert.deepEqual(page.items.map((i) => [i.id, i.action]), [['high', 'queued'], ['low', 'queued']]);
		assert.deepEqual((env.TRANSCODE_QUEUE.sent as { videoId: string }[]).map((j) => j.videoId), ['high', 'low']);
	});
});
