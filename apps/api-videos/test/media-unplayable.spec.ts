/**
 * Unplayable video manifest verification and recovery (lib/media/unplayable.ts):
 * - Exhausted `manifest_4xx` on GET /api/videos/:id/playback does not emit warn spam on every play.
 * - Server-side verification confirms 4xx before raising a deduplicated Errors page item with Retry.
 * - Client-only / spoofed reports where the server probe returns 200 raise nothing.
 * - Transient 5xx / network failures raise nothing (provider health handles outages).
 * - Legacy records missing bunnyLibraryId self-heal when another configured Bunny library serves 200.
 * - Retry (POST /internal/media/playback/check) resolves playable/repaired videos, queues R2 transcode
 *   from a kept original, returns 404 on deleted videos, or keeps the item open with the reason.
 */
import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { resetLogging } from '@al-ummah/logger';
import { bunnyHostOf, pickLibrary, bunnyLibraries } from '../src/lib/bunny/libraries';
import { clearDeliverySettingsCache, writeDeliverySettings } from '../src/lib/media/r2-delivery';
import { clearHealthCache } from '../src/lib/media/health';
import { clearMediaSettingsCache } from '../src/lib/media/settings';
import {
	checkAndRecoverUnplayableVideo,
	clearUnplayableCache,
	UNPLAYABLE_RETRY_PATH,
	unplayableNeedsActionKey,
	verifyUnplayablePlayback,
} from '../src/lib/media/unplayable';
import { VideoPlayback } from '../src/endpoints/video/videoPlayback';
import { createMediaInternalRouter } from '../src/endpoints/media/mediaInternal';
import { errorHandler } from '../src/middleware/error-handler';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket, MemoryQueue, videoFixture } from './helpers';

const ID = '717fa589-b0a6-4014-a5cc-22d01cda54c8';
const NEW_HOST = 'vz-25839d05-80d.b-cdn.net';
const OLD_HOST = 'vz-215a1ffd-a5a.b-cdn.net';
const R2_READY = { status: 'ready', jobId: 'j1', rev: 'abcdefgh12345678', access: 'pub', attempts: 1, queuedAt: '2026-12-20T00:00:00Z' };

const lines: Record<string, unknown>[] = [];
const originalLog = { info: console.info, warn: console.warn };
const realFetch = globalThis.fetch;

before(() => {
	process.env.LOG_LEVEL = 'info';
	resetLogging();
	console.info = (e: unknown) => { lines.push(e as Record<string, unknown>); };
	console.warn = (e: unknown) => { lines.push(e as Record<string, unknown>); };
});

after(() => {
	console.info = originalLog.info;
	console.warn = originalLog.warn;
	delete process.env.LOG_LEVEL;
	resetLogging();
});

afterEach(() => {
	globalThis.fetch = realFetch;
	clearUnplayableCache();
	clearDeliverySettingsCache();
	clearMediaSettingsCache();
	clearHealthCache();
	lines.length = 0;
});

function setup(videoOverrides: Record<string, unknown> = {}) {
	clearUnplayableCache();
	clearDeliverySettingsCache();
	clearMediaSettingsCache();
	clearHealthCache();
	lines.length = 0;
	const db = new SqliteD1();
	const videos = new MemoryBucket({
		[ID]: videoFixture({
			id: ID,
			uploadStatus: 'ready',
			isPublic: true,
			playUrl: `https://${OLD_HOST}/${ID}/playlist.m3u8`,
			thumbnailUrl: `https://${OLD_HOST}/${ID}/thumbnail.jpg`,
			...videoOverrides,
		}),
	});
	const transcodeQueue = new MemoryQueue();
	const env = {
		videos,
		channels: new MemoryBucket(),
		global_settings: new MemoryBucket(),
		MEDIA_SIGN_KEY: 'sign-key',
		MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net',
		'bunny-stream-key': 'new-api-key',
		bunny_stream_library_id: '498994',
		bunny_hostname: NEW_HOST,
		BUNNY_TOKEN_KEY: 'new-token-key',
		BUNNY_SIGN_URLS: 'true',
		BUNNY_LEGACY_LIBRARY_ID: '400189',
		BUNNY_LEGACY_HOSTNAME: OLD_HOST,
		BUNNY_LEGACY_STREAM_KEY: 'old-api-key',
		BUNNY_LEGACY_TOKEN_KEY: 'old-token-key',
		ERRORS_INGEST_URL: 'https://errors.test/internal/errors',
		INTERNAL_API_KEY: 'internal-key',
		SEARCH_DB: db,
		TRANSCODE_QUEUE: transcodeQueue,
	};
	const app = new Hono();
	app.onError(errorHandler);
	app.use('*', (_c, next) => next());
	const router = fromHono(app);
	router.get('/api/videos/:id/playback', VideoPlayback);
	app.route('/internal/media', createMediaInternalRouter());
	return { env: env as never, raw: env, videos, db, transcodeQueue, app };
}

describe('bunnyHostOf handles scheme-less and http legacy URLs', () => {
	it('matches https, http, protocol-relative, and scheme-less Bunny CDN hosts', async () => {
		assert.equal(bunnyHostOf(`https://${OLD_HOST}/${ID}/playlist.m3u8`), OLD_HOST);
		assert.equal(bunnyHostOf(`http://${OLD_HOST}/${ID}/playlist.m3u8`), OLD_HOST);
		assert.equal(bunnyHostOf(`//${OLD_HOST}/${ID}/playlist.m3u8`), OLD_HOST);
		assert.equal(bunnyHostOf(`${OLD_HOST}/${ID}/playlist.m3u8`), OLD_HOST);
		assert.equal(bunnyHostOf('https://images.alummahnow.net/a.jpg'), undefined);

		const { env } = setup();
		const libs = await bunnyLibraries(env);
		assert.equal(pickLibrary(libs, { playUrl: `${OLD_HOST}/${ID}/playlist.m3u8` })?.libraryId, 400189);
	});
});

describe('exhausted manifest_4xx verification and admin Errors surfacing', () => {
	it('confirms 4xx once, raises an Errors page needs-action item with Retry, and does not warn on every play', async () => {
		const { env, app } = setup();
		await writeDeliverySettings(env, { mode: 'r2' }, 'admin-1');
		const probes: { url: string; method: string }[] = [];
		const errorsBodies: any[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === 'https://errors.test/internal/errors') {
				errorsBodies.push(JSON.parse(String(init?.body)));
				return new Response('{}', { status: 200 });
			}
			probes.push({ url, method: init?.method ?? 'GET' });
			return new Response('', { status: 404 });
		}) as typeof fetch;

		// First play: exhausted Bunny 4xx
		const res1 = await app.request(`/api/videos/${ID}/playback?exclude=bunny&reason=manifest_4xx`, { headers: { 'CF-Connecting-IP': '203.0.113.10' } }, env);
		assert.equal(res1.status, 200);
		assert.deepEqual(((await res1.json()) as { sources: unknown[] }).sources, []);

		// Second play within TTL: served from cache (no second Bunny probe, no second Errors post)
		const res2 = await app.request(`/api/videos/${ID}/playback?exclude=bunny&reason=manifest_4xx`, { headers: { 'CF-Connecting-IP': '203.0.113.11' } }, env);
		assert.equal(res2.status, 200);

		assert.equal(probes.length, 1, 'manifest probed only once within cache window');
		assert.equal(probes[0]!.method, 'HEAD');
		assert.ok(probes[0]!.url.startsWith(`https://${OLD_HOST}/bcdn_token=`));

		// No [Media] Playback fell back warnings emitted when all sources were exhausted
		const warns = lines.filter((l) => l.level === 'warn' && String(l.msg).includes('Playback fell back'));
		assert.equal(warns.length, 0, JSON.stringify(warns));
		const exhausted = lines.filter((l) => l.level === 'info' && l.msg === '[Media] Playback sources exhausted');
		assert.equal(exhausted.length, 2);

		// One needs-action event posted to admin Errors page with Retry
		const actions = errorsBodies.flatMap((b) => b.events ?? []).filter((e: any) => e.kind === 'action');
		assert.equal(actions.length, 1);
		assert.equal(actions[0].action.key, unplayableNeedsActionKey(ID));
		assert.equal(actions[0].action.itemType, 'video');
		assert.equal(actions[0].action.itemId, ID);
		assert.equal(actions[0].action.itemUrl, `/videos/${ID}`);
		assert.deepEqual(actions[0].action.retry, { kind: 'service', service: 'api-videos', path: UNPLAYABLE_RETRY_PATH, body: { videoId: ID } });
		assert.equal(actions[0].extra.httpStatus, 404);
		assert.equal(actions[0].extra.libraryId, 400189);
	});

	it('ignores client-only or spoofed manifest_4xx when server-side probe returns 200', async () => {
		const { env, videos } = setup();
		const errorsBodies: any[] = [];
		const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === 'https://errors.test/internal/errors') {
				errorsBodies.push(JSON.parse(String(init?.body)));
				return new Response('{}', { status: 200 });
			}
			return new Response('', { status: 200 });
		}) as typeof fetch;
		const video = JSON.parse(videos.store.get(ID)!);
		const out = await verifyUnplayablePlayback(env, undefined, video, 'bunny', { fetchImpl: fetchMock });
		assert.deepEqual(out, { outcome: 'playable', provider: 'bunny', status: 200 });
		assert.equal(errorsBodies.length, 0);
	});

	it('does not flag missing media on transient 5xx responses', async () => {
		const { env, videos } = setup();
		const errorsBodies: any[] = [];
		const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === 'https://errors.test/internal/errors') {
				errorsBodies.push(JSON.parse(String(init?.body)));
				return new Response('{}', { status: 200 });
			}
			return new Response('', { status: 503 });
		}) as typeof fetch;
		const video = JSON.parse(videos.store.get(ID)!);
		const out = await verifyUnplayablePlayback(env, undefined, video, 'bunny', { fetchImpl: fetchMock });
		assert.equal(out.outcome, 'transient');
		assert.equal(errorsBodies.length, 0);
	});

	it('self-heals bunnyLibraryId when a legacy record has no host/libraryId and 404s on primary but returns 200 on legacy', async () => {
		const { env, videos } = setup({ playUrl: undefined, thumbnailUrl: 'https://images.alummahnow.net/legacy.jpg' });
		const errorsBodies: any[] = [];
		const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === 'https://errors.test/internal/errors') {
				errorsBodies.push(JSON.parse(String(init?.body)));
				return new Response('{}', { status: 200 });
			}
			const parsed = new URL(url);
			if (parsed.hostname === NEW_HOST) return new Response('', { status: 404 });
			if (parsed.hostname === OLD_HOST) return new Response('', { status: 200 });
			return new Response('', { status: 404 });
		}) as typeof fetch;
		const video = JSON.parse(videos.store.get(ID)!);
		const out = await verifyUnplayablePlayback(env, undefined, video, 'bunny', { fetchImpl: fetchMock });
		assert.deepEqual(out, { outcome: 'repaired', provider: 'bunny', libraryId: 400189 });
		const saved = JSON.parse(videos.store.get(ID)!);
		assert.equal(saved.bunnyLibraryId, 400189);
		assert.equal(errorsBodies.flatMap((b) => b.events ?? []).length, 0);
	});
});

describe('POST /internal/media/playback/check Retry', () => {
	it('resolves when any ready source is playable again', async () => {
		const { env, app } = setup({ r2: R2_READY });
		await writeDeliverySettings(env, { mode: 'r2' }, 'admin-1');
		const resolved: any[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === 'https://errors.test/internal/errors') {
				resolved.push(JSON.parse(String(init?.body)));
				return new Response('{}', { status: 200 });
			}
			return new Response('', { status: 200 });
		}) as typeof fetch;

		const res = await app.request('/internal/media/playback/check', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ videoId: ID }),
		}, env);
		assert.equal(res.status, 200);
		assert.deepEqual((await res.json()) as unknown, { success: true, result: { status: 'playable', provider: 'r2' } });
		assert.deepEqual(resolved.flatMap((b) => b.resolved ?? []), [{ key: unplayableNeedsActionKey(ID) }]);
	});

	it('queues an R2 transcode when manifest is still 404 and a kept original exists', async () => {
		const { env, db, transcodeQueue } = setup();
		await db.prepare(`INSERT INTO media_originals (video_id, upload_id, bytes, parts, completed_at, deleted_at, keep) VALUES (?1, 'u1', 1000, 1, '2026-12-20T00:00:00Z', NULL, 'backfill')`).bind(ID).run();
		const fetchMock = (async () => new Response('', { status: 404 })) as typeof fetch;
		const out = await checkAndRecoverUnplayableVideo(env, undefined, ID, { fetchImpl: fetchMock });
		assert.equal(out.status, 'transcode_queued');
		assert.equal(transcodeQueue.messages.length, 1);
	});

	it('keeps item open with diagnostic reason when still 404 and no kept original exists', async () => {
		const { env } = setup();
		const fetchMock = (async () => new Response('', { status: 404 })) as typeof fetch;
		const out = await checkAndRecoverUnplayableVideo(env, undefined, ID, { fetchImpl: fetchMock });
		assert.equal(out.status, 'unplayable');
		if (out.status === 'unplayable') {
			assert.equal(out.provider, 'bunny');
			assert.equal(out.httpStatus, 404);
			assert.match(out.reason, /HTTP 404/);
		}
	});

	it('returns 404 for deleted or missing videos so admin-api dismisses the item', async () => {
		const { env, app } = setup({ isDeleted: true });
		globalThis.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch;
		const res = await app.request('/internal/media/playback/check', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ videoId: ID }),
		}, env);
		assert.equal(res.status, 404);
	});
});
