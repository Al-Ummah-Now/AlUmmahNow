/**
 * Studio's audio tracks page asks Bunny before it says "not ready" (release v2026.12.15.2, stage E2E
 * audio-tracks.player.spec.ts): an R2 + Bunny upload turns ready when Bunny's copy plays, which the
 * check loop (lib/processing/loop.ts) sees up to minutes later. GET /api/videos/:id/audio-tracks
 * syncs from Bunny's live state first, as the owner's upload-status does, so Studio says ready as
 * soon as Bunny does, and the dub can be added at once.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { forgetFeatureSwitches } from '@al-ummah/shared-types';
import { AudioTrackCreate, AudioTracksList } from '../src/endpoints/audio/audioTracks';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import { withSearchSync } from '../src/lib/search/sync';
import { JobsQueue, MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

type Json = Record<string, any>;
const HOST = 'vz-215a1ffd-a5a.b-cdn.net';
const GUID = '912859ed-e618-4d04-8438-874a74a251dd';
const PROCESSING = { guid: GUID, status: 2, encodeProgress: 0, availableResolutions: '' };
const FINISHED = { guid: GUID, status: 4, encodeProgress: 100, availableResolutions: '360p,240p', length: 4, storageSize: 499057, width: 426, height: 240, thumbnailFileName: 'thumbnail.jpg' };

let bunny: Record<string, unknown> | null = null;
let bunnyCalls = 0;
const realFetch = globalThis.fetch;

describe('Studio audio tracks: ready as soon as Bunny is done', () => {
	beforeEach(() => {
		forgetFeatureSwitches();
		bunny = null;
		bunnyCalls = 0;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (/^https:\/\/vz-[^/]+\/[^/]+\/thumbnail\.jpg/.test(url)) return new Response(null, { status: 200 });
			if (url.includes(`video.bunnycdn.com/library/`) && url.includes(`/videos/${GUID}`)) {
				bunnyCalls++;
				return bunny ? new Response(JSON.stringify(bunny), { status: 200 }) : new Response(null, { status: 404 });
			}
			return new Response('{}', { status: 200 });
		}) as typeof fetch;
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	async function setup(video: Json = {}) {
		const db = new SqliteD1();
		const pending: Promise<unknown>[] = [];
		const raw: Json = {
			SEARCH_DB: db,
			NOTIFICATIONS_DB: createSqliteD1(),
			ADMIN_JOBS_QUEUE: new JobsQueue(),
			queue: new MemoryQueue(),
			PROCESSING_CHECK_QUEUE: new MemoryQueue(),
			TRANSCODE_QUEUE: new MemoryQueue(),
			MEDIA_ORIGINALS: new MemoryBucket(),
			'bunny-stream-key': 'key',
			bunny_stream_library_id: '400189',
			bunny_hostname: HOST,
		};
		for (const b of ['videos', 'channels', 'profiles', 'playlists', 'global_settings']) raw[b] = new MemoryBucket();
		const env = withSearchSync(raw, { waitUntil: (p: Promise<unknown>) => void pending.push(p) }) as Json;
		await raw.channels.put('ch1', JSON.stringify({ id: 'ch1', userId: 'owner', name: 'Channel', members: [] }));
		await saveTier(db as never, 'dubs', { name: 'Dubs', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1, audioTracksPerVideo: 2 }, 'admin-1', { create: true });
		await assignTier(db as never, 'owner', 'dubs', 'admin-1');
		// An R2 + Bunny upload: R2's rendition is ready, Bunny's copy still encoding as far as the record knows
		await raw.videos.put(
			'v1',
			JSON.stringify({
				...videoFixture(),
				id: 'v1',
				userId: 'owner',
				channelId: 'ch1',
				language: 'ar',
				uploadStatus: 'processing',
				duration: undefined,
				dateCreated: new Date(Date.now() - 10 * 60_000).toISOString(),
				media: { providers: { bunny: { ref: GUID, status: 'processing' }, r2: { status: 'ready' } } },
				...video,
			}),
		);
		const app = buildApp(
			(r) => {
				r.get('/api/videos/:videoId/audio-tracks', AudioTracksList);
				r.post('/api/videos/:videoId/audio-tracks', AudioTrackCreate);
			},
			{ userId: 'owner' },
		);
		const call = async (method: string, body?: unknown) => {
			const res = await app.request(
				'/api/videos/v1/audio-tracks',
				{ method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) },
				env,
			);
			while (pending.length) await pending.shift();
			return { status: res.status, json: (await res.json().catch(() => ({}))) as Json };
		};
		const stored = async () => JSON.parse(await (await raw.videos.get('v1')).text());
		return { call, stored };
	}

	it('Bunny finished, the loop has not looked yet: Studio says ready and the record is ready', async () => {
		const t = await setup();
		bunny = FINISHED;
		const res = await t.call('GET');
		assert.equal(res.status, 200, JSON.stringify(res.json));
		assert.equal(res.json.data.ready, true, 'Studio reads Bunny now, not the loop\'s last look');
		assert.equal(bunnyCalls, 1);
		const v = await t.stored();
		assert.equal(v.uploadStatus, 'ready');
		assert.equal(v.duration, 4);
	});

	it('the dub is added at once (no 409 video_not_ready from a stale record)', async () => {
		const t = await setup();
		bunny = FINISHED;
		const res = await t.call('POST', { language: 'en', kind: 'dub', label: 'English', originalLanguage: 'ar', source: { type: 'upload', bytes: 1024, fileName: 'dub.m4a', contentType: 'audio/mp4' } });
		assert.equal(res.status, 201, JSON.stringify(res.json));
	});

	it('Bunny still encoding: not ready, as before', async () => {
		const t = await setup();
		bunny = PROCESSING;
		const res = await t.call('GET');
		assert.equal(res.status, 200);
		assert.equal(res.json.data.ready, false);
		assert.equal((await t.stored()).uploadStatus, 'processing');
	});

	it('a ready video never calls Bunny', async () => {
		const t = await setup({ uploadStatus: 'ready', duration: 4 });
		bunny = FINISHED;
		const res = await t.call('GET');
		assert.equal(res.json.data.ready, true);
		assert.equal(bunnyCalls, 0);
	});

	it('Bunny unreachable: Studio still loads from the stored record', async () => {
		const t = await setup();
		globalThis.fetch = (async () => {
			throw new Error('connect ECONNRESET');
		}) as typeof fetch;
		const res = await t.call('GET');
		assert.equal(res.status, 200, JSON.stringify(res.json));
		assert.equal(res.json.data.ready, false);
	});
});
