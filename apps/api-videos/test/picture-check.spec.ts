/**
 * The check of uploaded pictures (docs/features/blur-women.md §Uploaded pictures): who gets which picture to look at, and
 * that a woman's clear file leaves its public address, its caches and the share cards made from it.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clearPictureKey, forgetFeatureSwitches, shareCardFolder, shareCardId, shownPictureKey, writeFeatureSwitch } from '@al-ummah/shared-types';
import { createBlurPicturesInternalRouter } from '../src/endpoints/media/blurPicturesInternal';
import { BLUR_WOMEN_KEPT_KEY, forgetBlurWomen } from '../src/lib/blur-women';
import { deleteImageFile } from '../src/lib/media/imageFiles';
import { finishRemovals, LEASE_MS, MAX_ATTEMPTS, nextPicture, picturesWaiting, recheckFailed, releasePicture, reportPictureTrouble, savePictureResult } from '../src/lib/media/picture-check';
import { finishCopies } from '../src/lib/media/picture-state';
import { markIfPrivate, shownPictures } from '../src/lib/media/picture-blur';
import { stopPictureSweep, sweepPictureFiles } from '../src/lib/media/picture-files';
import { MemoryBucket } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = 1_800_000_000_000;
const REV = 'aaaaaaaa11111111';
const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
const women = { result: 'women' as const, bytes: bytes('blurred'), ext: 'jpg' };

const realFetch = globalThis.fetch;
let stored: Map<string, string>;
let storageStatus = 0;
/** A host whose calls fail; of the storage only the deletions */
let away = '';
let purged: string[];
beforeEach(() => {
	stored = new Map();
	storageStatus = 0;
	away = '';
	purged = [];
	globalThis.fetch = (async (input: string, init?: RequestInit) => {
		const { pathname, hostname, searchParams } = new URL(input);
		if (hostname === away && (hostname !== 'storage.bunnycdn.com' || init?.method === 'DELETE')) return new Response(null, { status: 500 });
		if (hostname === 'api.bunny.net') return purged.push(`bunny ${searchParams.get('url')}`), new Response(null);
		if (hostname === 'api.cloudflare.com') {
			const body = JSON.parse(init!.body as string) as { files?: string[]; prefixes?: string[] };
			purged.push(...(body.files ?? []).map((url) => `file ${url}`), ...(body.prefixes ?? []).map((url) => `prefix ${url}`));
			return Response.json({ success: true });
		}
		if (storageStatus) return new Response(null, { status: storageStatus });
		const file = stored.get(pathname);
		if (init?.method === 'DELETE') return new Response(null, { status: stored.delete(pathname) ? 200 : 404 });
		return file === undefined ? new Response(null, { status: 404 }) : new Response(file);
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

async function setup({ path = '/a.jpg', clear = 'public', on = true, rows = 1, deploy = { ENVIRONMENT: 'production' } as object } = {}) {
	forgetFeatureSwitches();
	forgetBlurWomen();
	const db = new SqliteD1();
	const insert = db.db.prepare("INSERT INTO picture_blur (path, clear, clear_rev, ext, created_at, updated_at) VALUES (?, ?, ?, 'jpg', ?, 1)");
	if (rows) insert.run(path, clear, REV, 1);
	const env = { videos: new MemoryBucket(), global_settings: new MemoryBucket(), SEARCH_DB: db, MEDIA: new MemoryBucket(), MEDIA_PRIVATE: new MemoryBucket(), MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net', image_storage_key: 'key', ZONE: 'zone', BUNNY_API_KEY: 'key', MEDIA_CDN_API_TOKEN: 'token', ...deploy } as any;
	if (clear === 'private') env.MEDIA_PRIVATE.store.set(clearPictureKey({ clearRev: REV, ext: 'jpg' }), 'clear');
	else if (path.startsWith('/pub/')) env.MEDIA.store.set(path.slice(1), 'clear');
	else stored.set(`/zone${path}`, 'clear');
	if (on) await writeFeatureSwitch(env, { key: 'blurWomen', enabled: true, expectedVersion: 0, actorId: 'usr_admin1', currentStored: false });
	forgetFeatureSwitches();
	const row = () => ({ ...db.db.prepare('SELECT state, clear, shown_rev, shown_ext, reason FROM picture_blur').get() }) as Record<string, string | null>;
	const left = () => (db.db.prepare('SELECT public_left AS n FROM picture_blur').get() as { n: number } | undefined)?.n;
	return { db, env, row, left, insert, clearKey: clearPictureKey({ clearRev: REV, ext: 'jpg' }) };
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
		assert.deepEqual(await picturesWaiting(env, NOW), { waiting: 0, oldest: null });
		assert.equal(await nextPicture(env, NOW), null);
	});

	it('tried too often: it fails, its file stays where it is, and it can be checked again', async () => {
		const { env, row } = await setup();
		for (let i = 0; i < MAX_ATTEMPTS; i++) assert.ok(await nextPicture(env, NOW + i * LEASE_MS));
		const late = NOW + MAX_ATTEMPTS * LEASE_MS;
		assert.equal(await nextPicture(env, late), null);
		assert.deepEqual(row(), { state: 'failed', clear: 'public', shown_rev: null, shown_ext: null, reason: 'tried too often' });
		assert.deepEqual([stored.size, env.MEDIA_PRIVATE.store.size], [1, 0]);
		assert.equal(await recheckFailed(env, 'bbbbbbbb11111111', late), 0);
		assert.equal(await recheckFailed(env, REV, late), 1);
		assert.equal((await nextPicture(env, late))?.rev, REV);
	});

	it('a file that can not be read stays at its address too', async () => {
		const { env, row } = await setup();
		await savePictureResult(env, REV, { result: 'failed', reason: 'unreadable' });
		assert.deepEqual([row().state, row().clear, stored.size], ['failed', 'public', 1]);
	});

	it('given out but never looked at: no try is counted', async () => {
		const { env } = await setup();
		for (let i = 0; i <= MAX_ATTEMPTS * 2; i++) {
			assert.equal((await nextPicture(env, NOW))?.rev, REV, String(i));
			assert.equal(await releasePicture(env, REV, NOW), true);
		}
	});

	it('the storage is away: no try is counted either', async () => {
		const { env } = await setup();
		storageStatus = 500;
		for (let i = 0; i <= MAX_ATTEMPTS * 2; i++) await assert.rejects(nextPicture(env, NOW + i * LEASE_MS), /500/);
		storageStatus = 0;
		assert.ok(await nextPicture(env, NOW + 20 * LEASE_MS));
	});

	it('the row of a deleted picture, made again by an old record, goes', async () => {
		const { env, row } = await setup();
		stored.clear();
		assert.equal(await nextPicture(env, NOW), null);
		assert.deepEqual(row(), {});
	});

	it("another environment's picture: its row goes, and its file is neither read nor touched", async () => {
		for (const [deploy, path] of [[{ IMAGE_FOLDER: 'qa' }, '/a.jpg'], [{ IMAGE_FOLDER: 'qa' }, '/env/stage/a.jpg'], [{ ENVIRONMENT: 'production' }, '/env/qa/a.jpg']] as const) {
			const { env, row } = await setup({ path, deploy });
			assert.equal(await savePictureResult(env, REV, women), false);
			assert.equal(await nextPicture(env, NOW), null);
			assert.deepEqual([row(), stored.get(`/zone${path}`), env.MEDIA_PRIVATE.store.size], [{}, 'clear', 0], path);
		}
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

	it('its addresses leave every cache, with any query, and so do its share cards', async () => {
		const { env } = await setup();
		await savePictureResult(env, REV, women);
		const url = 'https://images.alummahnow.net/a.jpg';
		const card = `/og/i/${shareCardId(url)}.jpg`;
		assert.deepEqual(purged.slice(0, 2), [`bunny ${url}`, `bunny ${url}*`]);
		assert.equal(purged.filter((p) => p === `file ${url}` || p === 'prefix images.alummahnow.net/a.jpg').length, 2);
		assert.deepEqual(purged.filter((p) => p.endsWith(card)).map((p) => p.split(' ')[0]), ['file', 'prefix']);
	});

	/** Every step of a result for a picture with a woman, each made to fail once */
	const steps: Record<string, (env: any) => () => void> = {
		'the copy is named': (env) => failing(env.SEARCH_DB, 'prepare', (sql: string) => sql.includes('INSERT INTO picture_copies')),
		'the copy is stored': (env) => failing(env.MEDIA, 'put', () => true),
		'the private file is stored': (env) => failing(env.MEDIA_PRIVATE, 'put', () => true),
		'the private file is looked for': (env) => failing(env.MEDIA_PRIVATE, 'head', () => true),
		'the row is written': (env) => failing(env.SEARCH_DB, 'prepare', (sql: string) => sql.includes('SET state')),
	};
	const removalSteps: Record<string, (env: any) => () => void> = {
		'the public file is removed': () => gone('storage.bunnycdn.com'),
		"Bunny's cache is emptied": () => gone('api.bunny.net'),
		'the share cards are looked for': (env) => failing(env.videos, 'list', () => true),
		"Cloudflare's cache is emptied": () => gone('api.cloudflare.com'),
		'the end is written': (env) => failing(env.SEARCH_DB, 'prepare', (sql: string) => sql.includes('SET public_left = 0')),
		"Bunny's key is missing": (env) => without(env, 'BUNNY_API_KEY'),
		"Cloudflare's token is missing": (env) => without(env, 'MEDIA_CDN_API_TOKEN'),
	};
	const copies = (env: any) => env.SEARCH_DB.db.prepare('SELECT kind, state FROM picture_copies').all().map((one: object) => ({ ...one }));
	function failing(on: any, method: string, when: (arg: string) => boolean) {
		const real = on[method];
		on[method] = function (...args: [string]) {
			if (when(args[0])) throw new Error('away');
			return real.apply(on, args);
		};
		return () => void (on[method] = real);
	}
	const gone = (host: string) => ((away = host), () => void (away = ''));
	const without = (env: any, key: string) => {
		const value = env[key];
		delete env[key];
		return () => void (env[key] = value);
	};
	const ended = (env: any, r: Record<string, string | null>, clearKey: string) => {
		assert.deepEqual([r.state, r.clear], ['women', 'private']);
		assert.deepEqual([...env.MEDIA.store.keys()], [shownPictureKey(r.shown_rev!, 'jpg')]);
		assert.deepEqual([[...env.MEDIA_PRIVATE.store.keys()], stored.size], [[clearKey], 0]);
	};

	for (const [step, fail] of Object.entries(steps)) {
		it(`fails when ${step}: the picture is where the row says and hidden, and the next try ends it`, async () => {
			const { env, row, left, clearKey } = await setup();
			const mend = fail(env);
			await assert.rejects(savePictureResult(env, REV, women), /away/);
			assert.deepEqual([row().state, row().clear, left(), stored.get('/zone/a.jpg')], ['waiting', 'public', 0, 'clear']);
			mend();
			assert.equal(new TextDecoder().decode((await nextPicture(env, NOW))?.bytes), 'clear');
			assert.equal(await savePictureResult(env, REV, women), true);
			// What the first try stored goes once it was given up
			await finishCopies(env, Date.now() + 3_600_000);
			ended(env, row(), clearKey);
			assert.deepEqual([left(), copies(env).length], [0, 1]);
		});

		it(`fails when ${step}, and the picture is deleted then: nothing is left`, async () => {
			const { env, row } = await setup();
			const mend = fail(env);
			await assert.rejects(savePictureResult(env, REV, women), /away/);
			mend();
			await deleteImageFile(env, '/a.jpg');
			assert.deepEqual([row(), env.MEDIA.store.size, env.MEDIA_PRIVATE.store.size, stored.size, copies(env).length], [{}, 0, 0, 0, 0]);
		});
	}

	for (const [step, fail] of Object.entries(removalSteps)) {
		it(`fails when ${step}: the result counts, and the rest is done later, with the switch off too`, async () => {
			const { env, row, left, clearKey } = await setup();
			const mend = fail(env);
			assert.equal(await savePictureResult(env, REV, women, NOW), true);
			assert.deepEqual([row().state, row().clear, left(), env.MEDIA_PRIVATE.store.get(clearKey) !== undefined], ['women', 'private', 1, true]);
			assert.deepEqual(await finishRemovals(env, NOW + 60_000), { removed: 0, left: 0 }, 'not at once again');
			assert.deepEqual(await finishRemovals(env, NOW + 3 * 60_000), { removed: 0, left: 1 });
			mend();
			await writeFeatureSwitch(env, { key: 'blurWomen', enabled: false, expectedVersion: 1, actorId: 'usr_admin1', currentStored: true });
			forgetFeatureSwitches();
			forgetBlurWomen();
			assert.deepEqual(await finishRemovals(env, NOW + 24 * 3_600_000), { removed: 1, left: 0 });
			ended(env, row(), clearKey);
			assert.equal(left(), 0);
		});
	}

	it('a step of the removal that fails keeps no other from being taken', async () => {
		const url = 'https://images.alummahnow.net/a.jpg';
		for (const step of ['the public file is removed', "Bunny's cache is emptied", "Bunny's key is missing", 'the share cards are looked for']) {
			const { env, left } = await setup();
			env.videos.store.set(`share-cards/v3/${await shareCardFolder('i', shareCardId(url))}x.jpg`, 'card');
			purged = [];
			const mend = removalSteps[step]!(env);
			await savePictureResult(env, REV, women, NOW);
			mend();
			assert.equal(left(), 1, step);
			assert.ok(purged.includes(`file ${url}`) && purged.includes('prefix images.alummahnow.net/a.jpg'), step);
			if (step !== 'the share cards are looked for') assert.equal(env.videos.store.size, 0, step);
			if (step !== 'the public file is removed') assert.equal(stored.size, 0, step);
			if (!step.startsWith('Bunny')) assert.ok(purged.includes(`bunny ${url}*`), step);
			stored.clear();
		}
	});

	it('one in the private folder whose check fails is shown by a public copy, also while it waits again, until a woman is found', async () => {
		const { env, db, row } = await setup({ clear: 'private' });
		const shown = async () => (await shownPictures(env, ['/a.jpg'])).get('/a.jpg') as { url?: string; hidden?: string };
		assert.ok((await shown()).hidden);
		const fail = () => savePictureResult(env, REV, { result: 'failed', reason: 'x' });
		await fail();
		const copy = shownPictureKey(row().shown_rev!, 'jpg');
		assert.deepEqual([row().state, row().clear, new TextDecoder().decode(env.MEDIA.store.get(copy))], ['failed', 'private', 'clear']);
		for (const again of [1, 2]) {
			assert.equal(new URL((await shown()).url!).pathname, `/${copy}`, String(again));
			assert.equal(await recheckFailed(env), 1);
			assert.equal(new URL((await shown()).url!).pathname, `/${copy}`, `${again}, waiting`);
			if (again === 1) await fail();
		}
		assert.deepEqual([...env.MEDIA.store.keys()], [copy], 'one copy is enough');
		const mend = gone('api.cloudflare.com');
		assert.equal(await savePictureResult(env, REV, women, NOW), true);
		assert.equal(row().state, 'women', 'she is blurred at once');
		assert.deepEqual(copies(env).map((one: { state: string }) => one.state).sort(), ['going', 'used'], 'the clear copy is not forgotten while a cache may have it');
		assert.deepEqual(await finishCopies(env, NOW + 60_000), { removed: 0, left: 0 }, 'not at once again');
		mend();
		purged = [];
		assert.deepEqual(await finishCopies(env, NOW + 3 * 60_000), { removed: 1, left: 0 });
		assert.deepEqual([...env.MEDIA.store.keys()], [shownPictureKey(row().shown_rev!, 'jpg')]);
		assert.notEqual(shownPictureKey(row().shown_rev!, 'jpg'), copy);
		assert.ok(purged.some((one) => one.startsWith('file ') && one.endsWith(copy)), 'the clear copy is in no cache');
		// Its clear file is lost: it fails all the same
		db.db.exec("UPDATE picture_blur SET state = 'waiting', shown_rev = NULL, shown_ext = NULL; DELETE FROM picture_copies");
		env.MEDIA_PRIVATE.store.clear();
		assert.equal(await fail(), true);
		assert.equal(row().state, 'failed');
	});

	it('the worker dies between the change and the purge: the clear copy of a picture with a woman still leaves every cache', async () => {
		const { env, row } = await setup({ clear: 'private' });
		await savePictureResult(env, REV, { result: 'failed', reason: 'x' }, NOW);
		const clear = shownPictureKey(row().shown_rev!, 'jpg');
		await recheckFailed(env, REV, NOW);
		// Dies with the file deleted and nothing purged or written since
		const { prepare } = env.SEARCH_DB;
		const mend = gone('api.cloudflare.com');
		env.SEARCH_DB.prepare = function (sql: string) { if (env.MEDIA.store.has(clear) === false) throw new Error('dead'); return prepare.call(this, sql); };
		await savePictureResult(env, REV, women, NOW).catch(() => undefined);
		env.SEARCH_DB.prepare = prepare;
		mend();
		assert.deepEqual([row().state, env.MEDIA.store.has(shownPictureKey(row().shown_rev!, 'jpg')), env.MEDIA.store.has(clear)], ['women', true, false], 'the row names a file that is there');
		purged = [];
		await finishCopies(env, NOW + 3_600_000);
		assert.ok(purged.some((one) => one.startsWith('file ') && one.endsWith(clear)));
		assert.equal(copies(env).length, 1);
	});

	it('a removal that fails takes no try of the check, and the check none of it', async () => {
		const { env, db, left, clearKey } = await setup({ clear: 'private' });
		stored.set('/zone/a.jpg', 'clear');
		db.db.exec('UPDATE picture_blur SET public_left = 1');
		const mend = gone('storage.bunnycdn.com');
		for (let i = 1; i < 8; i++) await finishRemovals(env, NOW + i * 2 * 24 * 3600_000);
		const tries = () => ({ ...db.db.prepare('SELECT attempts, next_at, public_tries FROM picture_blur').get() });
		assert.deepEqual(tries(), { attempts: 0, next_at: 0, public_tries: 7 });
		assert.equal((await nextPicture(env, NOW))?.rev, REV, 'it is still looked at');
		assert.equal(tries().public_tries, 7);
		mend();
		assert.equal(await savePictureResult(env, REV, women, NOW), true);
		assert.deepEqual([left(), tries().public_tries], [1, 7], 'its answer leaves them');
		assert.deepEqual(await finishRemovals(env, NOW + 30 * 24 * 3600_000), { removed: 1, left: 0 });
		assert.deepEqual([left(), stored.size, env.MEDIA_PRIVATE.store.has(clearKey)], [0, 0, true]);
	});

	it('a file that is stored at the public address during the removal is removed too', async () => {
		const { env, db, left } = await setup({ clear: 'private' });
		db.db.exec("UPDATE picture_blur SET state = 'women', public_left = 1");
		const { fetch } = globalThis;
		globalThis.fetch = (async (input: string, init?: RequestInit) => {
			const answer = await fetch(input, init);
			if (init?.method === 'DELETE') {
				globalThis.fetch = fetch;
				stored.set('/zone/a.jpg', 'clear');
				await markIfPrivate(env, '/a.jpg');
			}
			return answer;
		}) as typeof globalThis.fetch;
		await finishRemovals(env, NOW);
		assert.deepEqual([left(), stored.size], [1, 1]);
		await finishRemovals(env, NOW);
		assert.deepEqual([left(), stored.size], [0, 0]);
	});

	it('the private file is missing: the public one is never removed', async () => {
		const { env, db, left } = await setup();
		db.db.exec("UPDATE picture_blur SET state = 'women', clear = 'private', public_left = 1");
		assert.deepEqual(await finishRemovals(env, NOW), { removed: 0, left: 1 });
		assert.deepEqual([stored.size, left()], [1, 1]);
	});

	it("a row copied from another environment removes nothing", async () => {
		const { env, db, clearKey } = await setup({ deploy: { IMAGE_FOLDER: 'qa' } });
		db.db.exec("UPDATE picture_blur SET state = 'women', clear = 'private', public_left = 1");
		env.MEDIA_PRIVATE.store.set(clearKey, 'clear');
		assert.deepEqual(await finishRemovals(env, NOW), { removed: 0, left: 1 });
		assert.deepEqual([stored.size, purged], [1, []]);
	});

	it('a try that stopped halfway, then no woman: of that try only the private original stays, until the picture is deleted', async () => {
		const { env, row } = await setup();
		const mend = steps['the row is written']!(env);
		await assert.rejects(savePictureResult(env, REV, women), /away/);
		mend();
		assert.equal(await savePictureResult(env, REV, { result: 'none' }), true);
		await finishCopies(env, Date.now() + 3_600_000);
		assert.deepEqual([row().state, row().clear, row().shown_rev, stored.size, env.MEDIA.store.size, env.MEDIA_PRIVATE.store.size], ['none', 'public', null, 1, 0, 1]);
		await deleteImageFile(env, '/a.jpg');
		assert.deepEqual([stored.size, env.MEDIA_PRIVATE.store.size], [0, 0]);
	});

	it('deleted while it was looked at: nothing of it is left', async () => {
		const { env } = await setup();
		const put = env.MEDIA_PRIVATE.put.bind(env.MEDIA_PRIVATE);
		env.MEDIA_PRIVATE.put = async (...args: [string, ArrayBuffer]) => {
			await deleteImageFile(env, '/a.jpg');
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

describe('an admin is told once a day', () => {
	const told = async (sql: string, before?: (env: any) => Promise<unknown>) => {
		const { env, db } = await setup({ on: !!before });
		if (before) env.global_settings = new MemoryBucket({ [BLUR_WOMEN_KEPT_KEY]: { on: true } });
		await before?.(env);
		db.db.exec(sql);
		Object.assign(env, { ERRORS_INGEST_URL: 'https://errors.test/internal/errors', INTERNAL_API_KEY: 'test-internal-key-0123456789' });
		const posts: any[] = [];
		const real = globalThis.fetch;
		globalThis.fetch = (async (_url: string, init: RequestInit) => (posts.push(JSON.parse(String(init.body))), new Response('{}'))) as typeof fetch;
		const work: Promise<unknown>[] = [];
		try {
			await reportPictureTrouble(env, { waitUntil: (p: Promise<unknown>) => void work.push(p) } as never);
			await Promise.all(work);
		} finally {
			globalThis.fetch = real;
		}
		return { event: posts.find((p) => p.events)?.events[0], resolved: posts.find((p) => p.resolved)?.resolved };
	};

	it('of pictures that stay grey after a person blurred them', async () => {
		const grey = await told("UPDATE picture_blur SET state = 'women', clear = 'private', model = 'person'");
		assert.match(grey.event.message, /^Pictures that a person blurred [^:]*: 1\.$/);
		assert.match(grey.event.action.title, /could not be checked or moved/);
	});

	it('of failed checks and of public files that stay, and no more when there are none', async () => {
		const failed = await told("UPDATE picture_blur SET state = 'failed'");
		assert.equal(failed.event.action.key, 'picture-checks-failed');
		assert.match(failed.event.message, /^Checks that failed: 1\. [^:]*$/);
		assert.match((await told("UPDATE picture_blur SET state = 'women', clear = 'private', shown_rev = '1111111111111111', public_left = 1, public_tries = 5")).event.message, /^Public files that could not be removed: 1\./);
		const none = await told("UPDATE picture_blur SET public_left = 1, public_tries = 4, attempts = 9");
		assert.deepEqual([none.event, none.resolved], [undefined, [{ key: 'picture-checks-failed' }]]);
	});

	it('of private originals that wait, since when, and of a clean-up that is stopped', async () => {
		const wait = async (env: any) => {
			await env.MEDIA_PRIVATE.put('priv/pictures/dddddddd11111111/clear.png', 'x');
			await sweepPictureFiles(env, { now: Date.UTC(2030, 0, 2) });
		};
		const waits = await told('SELECT 1', wait);
		assert.match(waits.event.message, /no record names: 1, the first found on 2030-01-02\. .*the first on 2030-01-09\./);
		assert.equal(waits.event.action.title, 'Uploaded pictures need a look');
		assert.doesNotMatch(waits.event.message, /is stopped/);
		assert.match((await told('SELECT 1', (env) => stopPictureSweep(env, true))).event.message, /clean-up of picture files is stopped/);
	});
});

describe('the endpoints', () => {
	const app = createBlurPicturesInternalRouter();

	it('give a picture and take its answer', async () => {
		const { env, row } = await setup();
		assert.deepEqual(await (await app.request('/waiting', {}, env)).json(), { success: true, result: { waiting: 1, oldest: 1 } });
		const next = await app.request('/next', { method: 'POST' }, env);
		assert.deepEqual([next.headers.get('x-picture'), await next.text()], [REV, 'clear']);
		assert.equal((await app.request('/next', { method: 'POST' }, env)).status, 204);
		assert.equal((await app.request(`/${REV}/result?result=women&ext=jpg`, { method: 'POST', body: 'blurred' }, env)).status, 200);
		assert.equal(row().state, 'women');
	});

	it('give a picture back, and check failed ones again', async () => {
		const { env, db } = await setup();
		await app.request('/next', { method: 'POST' }, env);
		assert.deepEqual(await (await app.request(`/${REV}/release`, { method: 'POST' }, env)).json(), { success: true, result: { released: true } });
		assert.equal((await app.request('/next', { method: 'POST' }, env)).status, 200);
		await app.request(`/${REV}/result?result=failed&reason=x`, { method: 'POST' }, env);
		assert.equal((await app.request('/recheck?rev=../x', { method: 'POST' }, env)).status, 400);
		assert.deepEqual(await (await app.request('/recheck', { method: 'POST' }, env)).json(), { success: true, result: { waiting: 1 } });
		assert.deepEqual({ ...db.db.prepare('SELECT state, attempts, reason FROM picture_blur').get() }, { state: 'waiting', attempts: 0, reason: null });
	});

	it('refuse an answer that says nothing', async () => {
		const { env, row } = await setup();
		for (const query of ['', '?result=women&ext=jpg', '?result=women&ext=svg', '?result=failed', '?result=maybe']) {
			assert.equal((await app.request(`/${REV}/result${query}`, { method: 'POST' }, env)).status, 400, query);
		}
		assert.equal(row().state, 'waiting');
	});
});
