/** Thumbnails of live streams and premieres (#1891): upload, removal, and a premiere's public copy of its video's thumbnail. */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LiveStreamDelete } from '../src/endpoints/live/liveSession';
import { LiveThumbnailClear, LiveThumbnailUpload } from '../src/endpoints/live/liveThumbnail';
import { cancelPremiere, createPremiere, onHeldVideoRemoved, swapPremiere } from '../src/lib/live/premieres';
import { copyVideoThumbnail, dropCopiesOfVideo, removeStreamThumbnails } from '../src/lib/live/thumbnail';
import { MemoryBucket, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

type Json = Record<string, any>;
const HOST = 'media.example.net';
const V1 = '11111111-1111-4111-8111-111111111111';
const V2 = '22222222-2222-4222-8222-222222222222';

/** A PNG header of a size; the tag tells two images apart. */
function png(width: number, height: number, tag = 0): Uint8Array {
	const b = new Uint8Array(64);
	b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
	new DataView(b.buffer).setUint32(16, width);
	new DataView(b.buffer).setUint32(20, height);
	b[63] = tag;
	return b;
}

class ImageBucket {
	store = new Map<string, Uint8Array>();
	fail = false;
	async put(key: string, body: ArrayBuffer | Uint8Array) {
		if (this.fail) throw new Error('R2 down');
		this.store.set(key, new Uint8Array(body as ArrayBuffer));
	}
	async get(key: string) {
		const body = this.store.get(key);
		return body ? { arrayBuffer: async () => body.slice().buffer } : null;
	}
	async list({ prefix }: { prefix: string }) {
		return { objects: [...this.store.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false };
	}
	async delete(keys: string | string[]) {
		for (const key of [keys].flat()) this.store.delete(key);
	}
}

const realFetch = globalThis.fetch;
beforeEach(() => {
	globalThis.fetch = (async (url: string) => { throw new Error(`unexpected fetch ${url}`); }) as never;
});
afterEach(() => { globalThis.fetch = realFetch; });

async function setup() {
	const db = new SqliteD1();
	const env: Json = { SEARCH_DB: db, MEDIA: new ImageBucket(), MEDIA_PRIVATE: new ImageBucket(), MEDIA_PUBLIC_HOST: HOST, ENVIRONMENT: 'test' };
	for (const b of ['videos', 'channels', 'global_settings']) env[b] = new MemoryBucket();
	await env.global_settings.put('ops/media-delivery.json', JSON.stringify({ version: 2, providers: { bunny: { enabled: true }, r2: { enabled: true } }, thumbnails: { store: 'r2' } }));
	await env.channels.put('ch1', JSON.stringify({ id: 'ch1', userId: 'owner', name: 'Channel', members: [{ userId: 'viewer', role: 'viewer' }] }));
	for (const [i, id] of [V1, V2].entries()) {
		env.MEDIA_PRIVATE.store.set(`priv/${id}/r1/thumb.jpg`, png(1280, 720, i + 1));
		await env.videos.put(id, JSON.stringify({ ...videoFixture(), id, userId: 'owner', channelId: 'ch1', isPublic: false, uploadStatus: 'ready', duration: 600, width: 1920, height: 1080, title: 'T', thumbnailUrl: `https://${HOST}/priv/-/${id}/r1/thumb.jpg` }));
	}
	const read = async (key: string) => (await (await env.videos.get(key))?.json()) as Json;
	const stream = (id: string) => read(`livestream:${id}`);
	const as = (userId: string) => buildApp((r) => {
		r.post('/api/live-streams/:id/thumbnail', LiveThumbnailUpload);
		r.delete('/api/live-streams/:id/thumbnail', LiveThumbnailClear);
		r.delete('/api/live-streams/:id', LiveStreamDelete);
	}, { userId });
	const call = async (method: string, path: string, image?: Uint8Array, userId = 'owner') => {
		const form = new FormData();
		if (image) form.append('thumbnail', new File([image as never], 'a.png', { type: 'image/png' }));
		const res = await as(userId).request(`/api/live-streams/${path}`, { method, ...(image ? { body: form } : {}) }, env);
		return { status: res.status, json: (await res.json()) as Json };
	};
	const premiere = async () => {
		const made = await createPremiere(env as never, { video: await read(V1) as never, scheduledStartTime: new Date(Date.now() + 3_600_000).toISOString(), actorId: 'owner', fields: {} });
		assert.ok('stream' in made, JSON.stringify(made));
		db.db.prepare("INSERT INTO live_stream_metadata (stream_id, kind, premiere_video_id, status) VALUES (?, 'premiere', ?, 'scheduled')").run(made.stream.id, V1);
		return made.stream as Json;
	};
	const files = () => [...env.MEDIA.store.keys()].sort();
	/** The bytes a viewer gets at the stored address. */
	const shown = (s: Json) => env.MEDIA.store.get(String(s.thumbnailUrl).replace(`https://${HOST}/`, '')) as Uint8Array | undefined;
	return { db, env, read, stream, call, premiere, files, shown };
}

describe('a premiere shows its video’s thumbnail', () => {
	it('as its own public copy, since the video’s is private while it waits', async () => {
		const t = await setup();
		const s = await t.premiere();
		assert.ok(s.thumbnailUrl.startsWith(`https://${HOST}/pub/thumbs/${s.id}/`), s.thumbnailUrl);
		assert.ok(!JSON.stringify(s.thumbnailUrl).includes(V1), 'does not say which video it shows');
		assert.deepEqual([s.thumbnailType, t.shown(s)![63]], ['video', 1]);
	});

	it('without one when it cannot be copied; the premiere is still scheduled', async () => {
		const t = await setup();
		t.env.MEDIA.fail = true;
		const s = await t.premiere();
		assert.deepEqual([s.status, s.thumbnailUrl, s.thumbnailType], ['scheduled', undefined, undefined]);
	});

	it('never asks an address that is not ours', async () => {
		const t = await setup();
		await t.env.videos.put(V1, JSON.stringify({ ...(await t.read(V1)), thumbnailUrl: 'https://internal.example.org/x.jpg' }));
		assert.equal((await t.premiere()).thumbnailUrl, undefined);
	});

	it('never another video’s file, private or public', async () => {
		const t = await setup();
		t.env.MEDIA.store.set(`pub/thumbs/${V2}/a.png`, png(1280, 720, 5));
		t.env.MEDIA.store.set(`pub/thumbs/${V1}/a.png`, png(1280, 720, 6));
		const copyOf = async (path: string) => {
			const copy = await copyVideoThumbnail(t.env, 's1', { id: V1, thumbnailUrl: `https://${HOST}/${path}` });
			return copy.thumbnailUrl ? t.shown(copy)![63] : undefined;
		};
		for (const path of [`priv/-/${V2}/r1/thumb.jpg`, `pub/thumbs/${V2}/a.png`, `priv/-/${V1}/../${V2}/r1/thumb.jpg`]) assert.equal(await copyOf(path), undefined, path);
		assert.equal(await copyOf(`pub/thumbs/${V1}/a.png`), 6);
	});

	it('of the new video after a swap, and the old copy goes', async () => {
		const t = await setup();
		const s = await t.premiere();
		const swapped = await swapPremiere(t.env as never, s as never, await t.read(V2) as never, 'owner');
		assert.ok('stream' in swapped);
		assert.equal(t.shown(swapped.stream)![63], 2);
		assert.equal(t.files().length, 1);
	});

	it('until it started: a refused swap leaves the thumbnail and no other file', async () => {
		const t = await setup();
		const s = await t.premiere();
		await t.env.videos.put(`livestream:${s.id}`, JSON.stringify({ ...s, status: 'live' }));
		assert.deepEqual(await swapPremiere(t.env as never, s as never, await t.read(V2) as never, 'owner'), { problem: 'premiere_started' });
		assert.equal(t.shown(await t.stream(s.id))![63], 1);
		assert.equal(t.files().length, 1);
	});

	it('no longer when it is canceled or its video is removed; one under a takedown is left to the case', async () => {
		const t = await setup();
		const s = await t.premiere();
		await t.env.videos.put(V1, JSON.stringify({ ...(await t.read(V1)), csamTakedown: { caseId: 'c' }, isDeleted: true }));
		await onHeldVideoRemoved(t.env as never, await t.read(V1));
		assert.deepEqual([(await t.stream(s.id)).status, t.files().length], ['cancelled', 1]);
		await dropCopiesOfVideo(t.env, V1);
		assert.deepEqual([(await t.stream(s.id)).thumbnailUrl, t.files()], [undefined, []]);

		const u = await setup();
		const c = await u.premiere();
		await cancelPremiere(u.env as never, c.id, 'owner');
		assert.deepEqual([(await u.stream(c.id)).thumbnailUrl, u.files()], [undefined, []]);
	});
});

describe('an uploaded thumbnail', () => {
	it('replaces the one before, stays through a swap and a cancel, and a premiere goes back to its video’s', async () => {
		const t = await setup();
		const s = await t.premiere();
		for (const tag of [7, 8]) assert.equal((await t.call('POST', `${s.id}/thumbnail`, png(1920, 1080, tag))).status, 200);
		const stored = await t.stream(s.id);
		assert.deepEqual([stored.thumbnailType, t.shown(stored)![63], t.files().length], ['custom', 8, 1]);
		assert.ok('stream' in (await swapPremiere(t.env as never, stored as never, await t.read(V2) as never, 'owner')));
		assert.equal(t.shown(await t.stream(s.id))![63], 8);
		assert.equal((await t.call('DELETE', `${s.id}/thumbnail`)).status, 200);
		assert.equal(t.shown(await t.stream(s.id))![63], 2);
		await t.call('POST', `${s.id}/thumbnail`, png(1920, 1080, 9));
		await cancelPremiere(t.env as never, s.id, 'owner');
		assert.equal(t.shown(await t.stream(s.id))![63], 9);
	});

	it('is refused when it is not 16:9, not an image, too small, or not its team’s', async () => {
		const t = await setup();
		await t.env.videos.put('livestream:s1', JSON.stringify({ id: 's1', userId: 'owner', channelId: 'ch1', status: 'scheduled' }));
		const wrong = await t.call('POST', 's1/thumbnail', png(1080, 1920));
		assert.deepEqual([wrong.status, wrong.json.code], [422, 'thumbnail_shape']);
		for (const image of [undefined, new Uint8Array(64)]) {
			const refused = await t.call('POST', 's1/thumbnail', image);
			assert.deepEqual([refused.status, refused.json.code], [400, 'invalid_thumbnail']);
		}
		for (const who of ['viewer', 'stranger']) for (const method of ['POST', 'DELETE']) assert.equal((await t.call(method, 's1/thumbnail', method === 'POST' ? png(1920, 1080) : undefined, who)).status, 404);
		assert.equal((await t.call('POST', 'nope/thumbnail', png(1920, 1080))).status, 404);
		assert.deepEqual(t.files(), []);
	});

	it('goes with its stream, and never another stream’s', async () => {
		const t = await setup();
		for (const id of ['s1', 's2']) {
			await t.env.videos.put(`livestream:${id}`, JSON.stringify({ id, userId: 'owner', channelId: 'ch1', status: 'scheduled' }));
			assert.equal((await t.call('POST', `${id}/thumbnail`, png(1920, 1080))).status, 200);
		}
		// A record naming another stream's file does not delete it
		const other = (await t.stream('s2')).thumbnailUrl;
		await t.env.videos.put('livestream:s3', JSON.stringify({ id: 's3', userId: 'owner', channelId: 'ch1', status: 'scheduled', thumbnailUrl: other, thumbnailType: 'custom' }));
		await t.call('DELETE', 's3/thumbnail');
		assert.equal(t.files().length, 2);
		assert.equal((await t.call('DELETE', 's1')).status, 200);
		assert.deepEqual(t.files().map((k) => k.split('/')[2]), ['s2']);
		await removeStreamThumbnails(t.env, 's2');
		assert.deepEqual(t.files(), []);
	});
});
