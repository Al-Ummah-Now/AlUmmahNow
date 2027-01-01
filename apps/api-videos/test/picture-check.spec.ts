/**
 * The check of uploaded pictures (docs/features/blur-women.md §Uploaded pictures): who gets which picture to look at, and
 * that a woman's clear file leaves its public address, its caches and the share cards made from it.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clearPictureKey, forgetFeatureSwitches, shareCardFolder, shareCardId, shownPictureKey, writeFeatureSwitch } from '@al-ummah/shared-types';
import { createBlurPicturesInternalRouter } from '../src/endpoints/media/blurPicturesInternal';
import { forgetBlurWomen } from '../src/lib/blur-women';
import { erasePicture } from '../src/lib/media/picture-blur';
import { LEASE_MS, MAX_ATTEMPTS, nextPicture, picturesWaiting, savePictureResult } from '../src/lib/media/picture-check';
import { MemoryBucket } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = 1_800_000_000_000;
const REV = 'aaaaaaaa11111111';
const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
const women = { result: 'women' as const, bytes: bytes('blurred'), ext: 'jpg' };

const realFetch = globalThis.fetch;
let stored: Map<string, string>;
let storageStatus = 0;
beforeEach(() => {
	stored = new Map();
	storageStatus = 0;
	globalThis.fetch = (async (input: string, init?: RequestInit) => {
		const { pathname } = new URL(input);
		if (storageStatus) return new Response(null, { status: storageStatus });
		const file = stored.get(pathname);
		if (init?.method === 'DELETE') return new Response(null, { status: stored.delete(pathname) ? 200 : 404 });
		return file === undefined ? new Response(null, { status: 404 }) : new Response(file);
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

async function setup({ path = '/a.jpg', clear = 'public', on = true, rows = 1 } = {}) {
	forgetFeatureSwitches();
	forgetBlurWomen();
	const db = new SqliteD1();
	const insert = db.db.prepare("INSERT INTO picture_blur (path, clear, clear_rev, ext, created_at, updated_at) VALUES (?, ?, ?, 'jpg', ?, 1)");
	if (rows) insert.run(path, clear, REV, 1);
	const env = { videos: new MemoryBucket(), global_settings: new MemoryBucket(), SEARCH_DB: db, MEDIA: new MemoryBucket(), MEDIA_PRIVATE: new MemoryBucket(), MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net', image_storage_key: 'key', ZONE: 'zone' } as any;
	if (clear === 'private') env.MEDIA_PRIVATE.store.set(clearPictureKey({ clearRev: REV, ext: 'jpg' }), 'clear');
	else if (path.startsWith('/pub/')) env.MEDIA.store.set(path.slice(1), 'clear');
	else stored.set(`/zone${path}`, 'clear');
	if (on) await writeFeatureSwitch(env, { key: 'blurWomen', enabled: true, expectedVersion: 0, actorId: 'usr_admin1', currentStored: false });
	forgetFeatureSwitches();
	const row = () => ({ ...db.db.prepare('SELECT state, clear, shown_rev, shown_ext, reason FROM picture_blur').get() }) as Record<string, string | null>;
	return { db, env, row, insert, clearKey: clearPictureKey({ clearRev: REV, ext: 'jpg' }) };
}

describe('which picture is next', () => {
	it('each is given to one caller, and again when no answer came', async () => {
		const { env, insert } = await setup();
		insert.run('/b.jpg', 'public', 'bbbbbbbb11111111', 2);
		stored.set('/zone/b.jpg', 'other');
		const first = await nextPicture(env, NOW);
		assert.deepEqual([first?.rev, new TextDecoder().decode(first?.bytes)], [REV, 'clear']);
		assert.equal((await nextPicture(env, NOW))?.rev, 'bbbbbbbb11111111');
		assert.equal(await nextPicture(env, NOW), null);
		assert.equal((await nextPicture(env, NOW + LEASE_MS))?.rev, REV);
	});

	it('none while the switch is off', async () => {
		const { env } = await setup({ on: false });
		assert.equal(await picturesWaiting(env, NOW), 0);
		assert.equal(await nextPicture(env, NOW), null);
	});

	it('tried too often: it fails, is private from then on, and stays grey', async () => {
		const { env, row } = await setup();
		for (let i = 0; i < MAX_ATTEMPTS; i++) assert.ok(await nextPicture(env, NOW + i * LEASE_MS));
		assert.equal(await nextPicture(env, NOW + MAX_ATTEMPTS * LEASE_MS), null);
		assert.deepEqual(row(), { state: 'failed', clear: 'private', shown_rev: null, shown_ext: null, reason: 'tried too often' });
		assert.equal(stored.size, 0);
	});

	it('a file that is not in our storage fails without a word said about it being private', async () => {
		const { env, row } = await setup();
		stored.clear();
		assert.equal(await nextPicture(env, NOW), null);
		assert.deepEqual([row().state, row().clear, env.MEDIA_PRIVATE.store.size], ['failed', 'public', 0]);
	});

	it('the storage is away: nothing is decided', async () => {
		const { env, row } = await setup();
		storageStatus = 500;
		await assert.rejects(nextPicture(env, NOW), /500/);
		assert.equal(row().state, 'waiting');
	});
});

describe('the answer', () => {
	it('no woman: it stays where it is', async () => {
		const { env, row } = await setup();
		assert.equal(await savePictureResult(env, REV, { result: 'none' }), true);
		assert.deepEqual([row().state, row().clear, row().shown_rev, stored.size, env.MEDIA.store.size], ['none', 'public', null, 1, 0]);
	});

	it('no woman in a private one: a public copy of it', async () => {
		const { env, row } = await setup({ clear: 'private' });
		await savePictureResult(env, REV, { result: 'none' });
		const r = row();
		assert.deepEqual([r.state, r.clear], ['none', 'private']);
		assert.ok(env.MEDIA.store.has(shownPictureKey(r.shown_rev!, r.shown_ext!)));
	});

	for (const path of ['/community-posts/ch/a.jpg', '/pub/thumbs/v1/a.jpg']) {
		it(`a woman: the copy is shown and ${path} ends, with its share cards`, async () => {
			const { env, row, clearKey } = await setup({ path });
			const url = path.startsWith('/pub/') ? `https://media.qa.alummahnow.net${path}` : `https://images.alummahnow.net${path}`;
			env.videos.store.set(`share-cards/v3/${await shareCardFolder('i', shareCardId(url))}x.jpg`, 'card');
			await savePictureResult(env, REV, women);
			const r = row();
			assert.deepEqual([r.state, r.clear, r.shown_ext], ['women', 'private', 'jpg']);
			assert.deepEqual([...env.MEDIA.store.keys()], [shownPictureKey(r.shown_rev!, 'jpg')]);
			assert.deepEqual([...env.MEDIA_PRIVATE.store.keys()], [clearKey]);
			assert.deepEqual([stored.size, env.videos.store.size], [0, 0]);
		});
	}

	it('stopped before its last step: the next try finds the file where it was moved, and ends the same', async () => {
		const { env, row } = await setup();
		const prepare = env.SEARCH_DB.prepare.bind(env.SEARCH_DB);
		env.SEARCH_DB.prepare = (sql: string) => {
			if (sql.includes("SET state = ?2")) throw new Error('away');
			return prepare(sql);
		};
		await assert.rejects(savePictureResult(env, REV, women), /away/);
		env.SEARCH_DB.prepare = prepare;
		assert.equal(new TextDecoder().decode((await nextPicture(env, NOW))?.bytes), 'clear');
		await savePictureResult(env, REV, women);
		assert.deepEqual([row().state, row().clear, env.MEDIA_PRIVATE.store.size], ['women', 'private', 1]);
	});

	it('deleted while it was looked at: nothing of it is left', async () => {
		const { env } = await setup();
		const put = env.MEDIA_PRIVATE.put.bind(env.MEDIA_PRIVATE);
		env.MEDIA_PRIVATE.put = async (...args: [string, ArrayBuffer]) => {
			await erasePicture(env, '/a.jpg');
			return put(...args);
		};
		assert.equal(await savePictureResult(env, REV, women), false);
		assert.deepEqual([env.MEDIA.store.size, env.MEDIA_PRIVATE.store.size, stored.size], [0, 0, 0]);
	});

	it('a second answer changes nothing', async () => {
		const { env, row } = await setup();
		await savePictureResult(env, REV, women);
		const before = row();
		assert.equal(await savePictureResult(env, REV, { result: 'none' }), false);
		assert.deepEqual([row(), env.MEDIA.store.size, env.MEDIA_PRIVATE.store.size], [before, 1, 1]);
	});
});

describe('the endpoints', () => {
	const app = createBlurPicturesInternalRouter();

	it('give a picture and take its answer', async () => {
		const { env, row } = await setup();
		assert.deepEqual(await (await app.request('/waiting', {}, env)).json(), { success: true, result: { waiting: 1 } });
		const next = await app.request('/next', { method: 'POST' }, env);
		assert.deepEqual([next.headers.get('x-picture'), await next.text()], [REV, 'clear']);
		assert.equal((await app.request('/next', { method: 'POST' }, env)).status, 204);
		assert.equal((await app.request(`/${REV}/result?result=women&ext=jpg`, { method: 'POST', body: 'blurred' }, env)).status, 200);
		assert.equal(row().state, 'women');
	});

	it('refuse an answer that says nothing', async () => {
		const { env, row } = await setup();
		for (const query of ['', '?result=women&ext=jpg', '?result=women&ext=svg', '?result=failed', '?result=maybe']) {
			assert.equal((await app.request(`/${REV}/result${query}`, { method: 'POST' }, env)).status, 400, query);
		}
		assert.equal(row().state, 'waiting');
	});
});
