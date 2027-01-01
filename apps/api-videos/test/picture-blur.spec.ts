/**
 * Uploaded pictures while women are blurred (docs/features/blur-women.md §Uploaded pictures): what every answer shows
 * of one, and that a deleted picture leaves nothing behind.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { brandOf } from '@al-ummah/tenancy';
import { clearPictureKey, forgetFeatureSwitches, pictureShown, shownPictureKey, verifyMediaFileToken, writeFeatureSwitch, type PictureBlur } from '@al-ummah/shared-types';
import { forgetBlurWomen } from '../src/lib/blur-women';
import { deleteImageFile, listImageFolder } from '../src/lib/media/imageFiles';
import { forgetNoVideo } from '../src/lib/media/blur-guard';
import { erasePicture, FIRST_READ_MS, forgetPictures, picturePath, somePrivate } from '../src/lib/media/picture-blur';
import { deleteDesignImage } from '../src/lib/channel-design/images';
import { removeStreamThumbnails } from '../src/lib/live/thumbnail';
import { answerMayNameClear, blurGuardMiddleware } from '../src/middleware/blur-guard';
import { bunnySigningMiddleware } from '../src/middleware/bunny-signing';
import { MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const HOST = 'media.qa.alummahnow.net';
const IMAGES = 'https://images.alummahnow.net';
const GREY = `https://${HOST}/pub/pictures/grey/picture.png`;
const ID = '912859ed-e618-4d04-8438-874a74a251dd';
const row = (path: string, more: Partial<PictureBlur> = {}): PictureBlur => ({ path, state: 'waiting', clear: 'private', clearRev: `c${path.replace(/[^a-z]/g, '')}`, ext: 'jpg', shownRev: null, shownExt: null, ...more });
const copy = (rev: string) => `https://${HOST}/pub/pictures/${rev}/picture.jpg`;

async function setup(rows: PictureBlur[] = [], { on = true }: { on?: boolean } = {}) {
	forgetFeatureSwitches();
	forgetBlurWomen();
	forgetNoVideo();
	forgetPictures();
	const db = new SqliteD1();
	const insert = db.db.prepare('INSERT INTO picture_blur (path, state, clear, clear_rev, ext, shown_rev, shown_ext, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)');
	const MEDIA = new MemoryBucket();
	const MEDIA_PRIVATE = new MemoryBucket();
	for (const r of rows) {
		insert.run(r.path, r.state, r.clear, r.clearRev, r.ext, r.shownRev, r.shownExt);
		if (r.clear === 'private') MEDIA_PRIVATE.store.set(clearPictureKey(r), 'clear');
		if (r.shownRev) MEDIA.store.set(shownPictureKey(r.shownRev, r.shownExt!), 'shown');
	}
	const env = { videos: new MemoryBucket(), global_settings: new MemoryBucket(), SEARCH_DB: db, MEDIA, MEDIA_PRIVATE, MEDIA_PUBLIC_HOST: HOST, MEDIA_SIGN_KEY: 'sign-key', ENVIRONMENT: 'production', image_storage_key: 'key', ZONE: 'zone' } as any;
	if (on) await writeFeatureSwitch(env, { key: 'blurWomen', enabled: true, expectedVersion: 0, actorId: 'usr_admin1', currentStored: false });
	forgetFeatureSwitches();
	const send = async (body: unknown, editor = false) => {
		const app = new Hono();
		app.use('*', bunnySigningMiddleware);
		app.use('*', blurGuardMiddleware);
		app.get('/', (c) => {
			if (editor) answerMayNameClear(c);
			return c.json(body as never);
		});
		return (await app.request('/', {}, env)).text();
	};
	const answer = async (body: unknown, editor?: boolean) => JSON.parse(await send(body, editor)) as any;
	const left = () => [db.db.prepare('SELECT count(*) AS n FROM picture_blur').get()!.n, MEDIA.store.size, MEDIA_PRIVATE.store.size];
	return { db, env, send, answer, left };
}

describe('which picture is shown', () => {
	it('only a checked one, and its copy where its clear file is private', () => {
		assert.equal(pictureShown(undefined), 'hidden');
		for (const state of ['waiting', 'failed'] as const) assert.equal(pictureShown(row('/a', { state, shownRev: 'x', shownExt: 'jpg' })), 'hidden');
		assert.equal(pictureShown(row('/a', { state: 'women' })), 'hidden', 'no blurred copy yet');
		assert.equal(pictureShown(row('/a', { state: 'women', clear: 'public' })), 'hidden');
		assert.equal(pictureShown(row('/a', { state: 'women', clear: 'public', shownRev: 'x', shownExt: 'jpg' })), 'copy');
		assert.equal(pictureShown(row('/a', { state: 'none', clear: 'public' })), 'original');
		assert.equal(pictureShown(row('/a', { state: 'none' })), 'hidden');
		assert.equal(pictureShown(row('/a', { state: 'none', shownRev: 'x', shownExt: 'jpg' })), 'copy');
	});

	it('finds a picture by any form of its address, and no other address', () => {
		const at = (url: string) => picturePath(url, brandOf('default'), HOST);
		assert.equal(at(`${IMAGES}/a_avatar.jpg?width=100&quality=85`), '/a_avatar.jpg');
		assert.equal(at('images.alummahnow.net/درس أول.jpg'), '/درس أول.jpg');
		assert.equal(at(`${IMAGES}/${encodeURIComponent('درس أول')}.jpg`), '/درس أول.jpg');
		assert.equal(at(`https://${HOST}/pub/thumbs/${ID}/x.jpg`), `/pub/thumbs/${ID}/x.jpg`);
		for (const url of [`https://${HOST}/pub/${ID}/aaaa/thumb.jpg`, 'https://images.example.org/a.jpg', 'x', '', copy('abcd')]) assert.equal(at(url), null, url);
	});
});

describe('one file has one key', () => {
	const at = (path: string) => picturePath(`${IMAGES}${path}`, brandOf('default'), HOST);

	it('an older address with two slashes is the same file', () => {
		assert.equal(at('//a_avatar.jpg'), '/a_avatar.jpg');
		assert.equal(at('/env/qa/thumbnails/v/a.jpg'), '/env/qa/thumbnails/v/a.jpg');
	});

	it('any other way to write a second address of it has none', () => {
		for (const path of ['/x/%2e%2e/avatars/v.jpg', '/x/../v.jpg', '/x/%2E/v.jpg', '/thumbnails/%252e%252e/v.jpg', '/%2e%2e%2fv.jpg', '/%2e%2e%5cv.jpg', '/thumbnails//v.jpg', '/thumbnails/v/a%5cb.jpg', '/thumbnails/v\\a.jpg', '/some/folder/a.jpg', '/thumbnails/a.jpg/']) assert.equal(at(path), '', path);
	});

	it('such an address is grey and gets no row, and neither does a file of another environment', async () => {
		const { answer, db, env } = await setup([row('/v.jpg', { state: 'none', clear: 'public' })]);
		assert.equal((await answer({ avatarUrl: `${IMAGES}/x/%2e%2e/v.jpg`, text: `see ${IMAGES}/x/%2e%2e/v.jpg` })).avatarUrl, GREY);
		const rows = () => db.db.prepare('SELECT path FROM picture_blur ORDER BY path').all().map((r) => r.path);
		assert.deepEqual(rows(), ['/v.jpg']);
		Object.assign(env, { ENVIRONMENT: undefined, IMAGE_FOLDER: 'qa' });
		assert.equal((await answer({ avatarUrl: `${IMAGES}/theirs_avatar.jpg` })).avatarUrl, GREY);
		await answer({ avatarUrl: `${IMAGES}/env/qa/own_avatar.jpg`, coverUrl: `https://${HOST}/pub/thumbs/v1/a.jpg` });
		assert.deepEqual(rows(), ['/env/qa/own_avatar.jpg', '/pub/thumbs/v1/a.jpg', '/v.jpg']);
	});
});

describe('the switch is on', () => {
	const rows = [
		row('/woman_avatar.jpg', { state: 'women', shownRev: 'blurredone', shownExt: 'jpg' }),
		row('/man_avatar.jpg', { state: 'none', clear: 'public' }),
		row('/new_avatar.jpg'),
		row('/community-posts/ch/p.jpg', { state: 'women', clear: 'public', shownRev: 'blurredtwo', shownExt: 'jpg' }),
	];

	it('gives the blurred copy, the checked picture, or a grey one, in every place an answer names it', async () => {
		const { answer } = await setup(rows);
		const out = await answer({
			channel: { id: 'ch', avatarUrl: `${IMAGES}/woman_avatar.jpg`, coverUrl: `${IMAGES}/man_avatar.jpg`, pendingImages: { avatarUrl: { url: `${IMAGES}/new_avatar.jpg` } } },
			posts: [{ id: 'p', images: [{ url: `${IMAGES}/community-posts/ch/p.jpg` }], article: { body: `text ![a](${IMAGES}/community-posts/ch/p.jpg) and ![b](${IMAGES}/new_avatar.jpg) more` } }],
			list: [`${IMAGES}/woman_avatar.jpg`],
			schemeless: { avatarUrl: 'images.alummahnow.net/woman_avatar.jpg' },
		});
		assert.equal(out.channel.avatarUrl, copy('blurredone'));
		assert.equal(out.channel.coverUrl, `${IMAGES}/man_avatar.jpg`);
		assert.equal(out.channel.pendingImages.avatarUrl.url, GREY);
		assert.equal(out.posts[0].images[0].url, copy('blurredtwo'));
		assert.equal(out.posts[0].article.body, `text ![a](${copy('blurredtwo')}) and ![b](${GREY}) more`);
		assert.deepEqual(out.list, [copy('blurredone')]);
		assert.equal(out.schemeless.avatarUrl, copy('blurredone'));
	});

	it('a picture without a row is grey and waits for a check from then on', async () => {
		const { answer, db, env } = await setup();
		const avatarUrl = `${IMAGES}/old_avatar.png`;
		assert.equal((await answer({ avatarUrl })).avatarUrl, GREY);
		assert.ok(env.MEDIA.store.has('pub/pictures/grey/picture.png'));
		assert.equal((await answer({ avatarUrl })).avatarUrl, GREY);
		const [noted, ...more] = db.db.prepare('SELECT path, state, clear, ext FROM picture_blur').all().map((r) => ({ ...r }));
		assert.deepEqual([noted, more.length], [{ path: '/old_avatar.png', state: 'waiting', clear: 'public', ext: 'png' }, 0]);
	});

	it('the cover of a playlist is checked like an avatar; a picture at another site is grey', async () => {
		const { answer } = await setup(rows);
		const out = await answer({ playlist: { id: 'pl', thumbnailUrl: `${IMAGES}/new_avatar.jpg` }, other: { id: 'pl', thumbnailUrl: `${IMAGES}/woman_avatar.jpg` }, user: { avatarUrl: 'https://pictures.example.org/me.jpg' }, site: { avatarUrl: 'https://cms.alummahnow.net/media/x.jpg' }, link: { url: 'https://example.org/page' } });
		assert.deepEqual([out.playlist.thumbnailUrl, out.other.thumbnailUrl, out.user.avatarUrl], [GREY, copy('blurredone'), GREY]);
		assert.deepEqual([out.site.avatarUrl, out.link.url], ['https://cms.alummahnow.net/media/x.jpg', 'https://example.org/page']);
	});

	it("a video's uploaded cover is shown once it is checked, and the video's own frame until then", async () => {
		const path = `/pub/thumbs/${ID}/x.jpg`;
		const cover = `https://${HOST}${path}`;
		const video = videoFixture({ id: ID, isPublic: true, r2: { status: 'ready', rev: 'aaaaaaaa11111111', access: 'pub' }, womenBlur: { of: 'aaaaaaaa11111111', result: 'women', blurred: { rev: 'cccccccc33333333', access: 'pub' } } });
		const at = async (rows: PictureBlur[]) => {
			const { answer, env } = await setup(rows);
			env.videos.store.set(ID, JSON.stringify(video));
			const out = await answer({ id: ID, thumbnailUrl: cover, thumbnailSizes: { hd: cover } });
			assert.equal(out.thumbnailSizes.hd, out.thumbnailUrl);
			return out.thumbnailUrl;
		};
		assert.equal(await at([]), `https://${HOST}/pub/${ID}/cccccccc33333333/thumb.jpg`);
		assert.equal(await at([row(path, { state: 'none', clear: 'public' })]), cover);
		assert.equal(await at([row(path, { state: 'women', shownRev: 'blurredone', shownExt: 'jpg' })]), copy('blurredone'));
	});

	it('the database is away: every uploaded picture is grey', async () => {
		const { answer, env } = await setup(rows);
		const prepare = env.SEARCH_DB.prepare.bind(env.SEARCH_DB);
		env.SEARCH_DB.prepare = (sql: string) => {
			if (sql.includes('picture_blur')) throw new Error('away');
			return prepare(sql);
		};
		const out = await answer({ avatarUrl: `${IMAGES}/man_avatar.jpg` });
		assert.equal(out.avatarUrl, GREY);
	});
});

describe('the switch is off, or the answer is the editor’s own', () => {
	const body = { avatarUrl: `${IMAGES}/a.jpg`, coverUrl: `${IMAGES}/b.jpg`, text: `see ${IMAGES}/a.jpg now`, bannerUrl: `${IMAGES}/c.jpg` };

	it('nothing changes by a byte, and one small question a minute is asked, while no picture is private', async () => {
		const { send, env } = await setup([row('/a.jpg', { clear: 'public', state: 'women', shownRev: 'x', shownExt: 'jpg' })], { on: false });
		const asked: string[] = [];
		const prepare = env.SEARCH_DB.prepare.bind(env.SEARCH_DB);
		env.SEARCH_DB.prepare = (sql: string) => {
			if (sql.includes('picture_blur')) asked.push(sql);
			return prepare(sql);
		};
		for (let i = 0; i < 3; i++) assert.equal(await send(body), JSON.stringify(body));
		assert.equal(asked.length, 1);
	});

	it('no answer waits for the question, and answers on their way together ask it once', async () => {
		const { send, env } = await setup([], { on: false });
		let asked = 0;
		let slow = 0;
		const prepare = env.SEARCH_DB.prepare.bind(env.SEARCH_DB);
		env.SEARCH_DB.prepare = (sql: string) => {
			if (!sql.includes('picture_blur')) return prepare(sql);
			asked++;
			return { first: () => new Promise((done) => setTimeout(done, slow, null)) };
		};
		const time = async () => {
			const from = performance.now();
			assert.deepEqual(await Promise.all([1, 2, 3].map(() => send(body))), [1, 2, 3].map(() => JSON.stringify(body)));
			return performance.now() - from;
		};
		await send({});
		forgetPictures();
		asked = 0;
		slow = 1500;
		const first = await time();
		assert.ok(first < FIRST_READ_MS + 400, `${first} ms`);
		assert.equal(asked, 1);
		// Known, and older than a minute: the last answer applies at once
		await new Promise((done) => setTimeout(done, 1500));
		const now = Date.now;
		try {
			Date.now = () => now() + 61_000;
			const later = await time();
			assert.ok(later < FIRST_READ_MS, `${later} ms`);
			assert.equal(asked, 2);
		} finally {
			Date.now = now;
		}
	});

	it('the question has no answer: nothing is private while the feature is locked', async () => {
		const { send, env } = await setup([row('/a.jpg')], { on: false });
		const prepare = env.SEARCH_DB.prepare.bind(env.SEARCH_DB);
		env.SEARCH_DB.prepare = (sql: string) => {
			if (sql.includes('picture_blur')) throw new Error('away');
			return prepare(sql);
		};
		assert.equal(await send(body), JSON.stringify(body));
		assert.equal(await somePrivate(env), false);
	});

	for (const on of [false, true]) {
		it(`a clear file that is private gets a signed address (${on ? 'editor, on' : 'off'})`, async () => {
			const { answer } = await setup([row('/a.jpg', { clearRev: 'clearone', state: 'women', shownRev: 'x', shownExt: 'jpg' }), row('/b.jpg', { state: 'none', shownRev: 'asitis', shownExt: 'jpg' })], { on });
			const out = await answer(body, on);
			const { host, pathname } = new URL(out.avatarUrl);
			const signed = /^\/priv\/([^/]+)\/pictures\/clearone\/clear\.jpg$/.exec(pathname);
			assert.equal(host, HOST);
			assert.ok(signed && (await verifyMediaFileToken('sign-key', signed[1], 'pictures', 'clearone', 'clear.jpg')), out.avatarUrl);
			assert.equal(out.text, `see ${out.avatarUrl} now`);
			assert.equal(out.coverUrl, copy('asitis'));
			assert.equal(out.bannerUrl, body.bannerUrl);
		});
	}
});

describe('a picture is deleted', () => {
	const realFetch = globalThis.fetch;
	let listed: string[] = [];
	const deleted: string[] = [];
	beforeEach(() => {
		listed = [];
		deleted.length = 0;
		globalThis.fetch = (async (input: string, init?: RequestInit) => {
			const { pathname } = new URL(input);
			if (init?.method !== 'DELETE') return Response.json(listed.map((ObjectName) => ({ ObjectName })));
			deleted.push(pathname);
			return new Response(null, { status: 404 });
		}) as typeof fetch;
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	it('its private clear file, its copy and its row go with it', async () => {
		const { env, left } = await setup([row('/a.jpg', { state: 'women', shownRev: 'x', shownExt: 'jpg' })]);
		await deleteImageFile(env, '/a.jpg');
		assert.deepEqual(left(), [0, 0, 0]);
		assert.deepEqual(deleted, ['/zone/a.jpg']);
	});

	it('a private file that the row does not know of yet goes too, and any form of the path finds the row', async () => {
		const { env, left } = await setup([row('/a_avatar.jpg', { clear: 'public' })]);
		env.MEDIA_PRIVATE.store.set(clearPictureKey(row('/a_avatar.jpg')), 'clear');
		await deleteImageFile(env, '//a_avatar.jpg');
		assert.deepEqual(left(), [0, 0, 0]);
	});

	it('an image of a channel design leaves nothing behind either', async () => {
		const path = '/channel-design/ch/img_a.jpg';
		const { env, left } = await setup([row(path, { state: 'women', shownRev: 'x', shownExt: 'jpg' })]);
		env.channel_sections = new MemoryBucket({ 'design/ch/images.json': [{ id: 'img_a', url: `${IMAGES}${path}`, alt: '', contentType: 'image/jpeg', bytes: 1, status: 'approved' }] });
		await deleteDesignImage(env, 'ch', 'img_a');
		assert.deepEqual(left(), [0, 0, 0]);
		assert.deepEqual(deleted, [`/zone${path}`]);
	});

	it('a folder names the private ones too, and no other folder’s', async () => {
		const { env } = await setup([row('/community-posts/ch/a.jpg'), row('/community-posts/ch2/b.jpg'), row('/community-posts/ch/c.jpg', { clear: 'public' })]);
		listed = ['c.jpg', 'd.jpg'];
		assert.deepEqual((await listImageFolder(env, '/community-posts/ch/')).sort(), ['/community-posts/ch/a.jpg', '/community-posts/ch/c.jpg', '/community-posts/ch/d.jpg']);
	});

	it('the covers of a stream on R2 go by their folder', async () => {
		const { env, left } = await setup([row('/pub/thumbs/ls-1/a.jpg', { state: 'women', shownRev: 'x', shownExt: 'jpg' })]);
		await removeStreamThumbnails(env, 'ls-1');
		assert.deepEqual(left(), [0, 0, 0]);
	});

	it('a file that can’t be deleted keeps the row, so a next try finds it', async () => {
		const { env, left } = await setup([row('/a.jpg')]);
		env.MEDIA_PRIVATE.delete = async () => {
			throw new Error('R2 is away');
		};
		await assert.rejects(erasePicture(env, '/a.jpg'), /R2 is away/);
		assert.deepEqual(left(), [1, 0, 1]);
	});

	it('a check that ends in between leaves no copy', async () => {
		const { env, db, left } = await setup([row('/a.jpg')]);
		const del = env.MEDIA_PRIVATE.delete.bind(env.MEDIA_PRIVATE);
		env.MEDIA_PRIVATE.delete = async (key: string) => {
			db.db.prepare("UPDATE picture_blur SET state = 'women', shown_rev = 'late', shown_ext = 'jpg' WHERE shown_rev IS NULL").run();
			env.MEDIA.store.set(shownPictureKey('late', 'jpg'), 'shown');
			return del(key);
		};
		await erasePicture(env, '/a.jpg');
		assert.deepEqual(left(), [0, 0, 0]);
	});
});
