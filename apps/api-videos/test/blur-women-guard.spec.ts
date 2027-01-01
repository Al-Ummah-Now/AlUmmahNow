/**
 * The guard over every answer while women are blurred (docs/features/blur-women.md §The guard). Off: every
 * answer is byte for byte what it was. On: no answer names a file of the clear version, whichever list it
 * came from, and a cover is the cover of the version that plays.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { forgetFeatureSwitches, projectVideo, writeFeatureSwitch } from '@al-ummah/shared-types';
import { forgetBlurWomen } from '../src/lib/blur-women';
import { forgetNoVideo, isStandInCover, MAX_RECORD_READS } from '../src/lib/media/blur-guard';
import { answerMayNameClear, blurGuardMiddleware, clearOf } from '../src/middleware/blur-guard';
import { bunnySigningMiddleware, clearOwnerCache } from '../src/middleware/bunny-signing';
import { sitemapPage } from '../src/lib/sitemap';
import { MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const HOST = 'media.qa.alummahnow.net';
const BUNNY = 'vz-cb79844a-c5d.b-cdn.net';
const ID = '912859ed-e618-4d04-8438-874a74a251dd';
const OTHER = 'a12859ed-e618-4d04-8438-874a74a251dd';
const CLEAR = 'aaaaaaaa11111111';
const VEIL = { rev: 'bbbbbbbb22222222', access: 'pub' };
const BLURRED = { rev: 'cccccccc33333333', access: 'pub' };
const WOMEN = { of: CLEAR, veil: VEIL, result: 'women', blurred: BLURRED };
const at = (rev: string, file = 'thumb.jpg', id = ID) => `https://${HOST}/pub/${id}/${rev}/${file}`;

async function setup(womenBlur: unknown, { on = true, indexed = true, more = {} }: { on?: boolean; indexed?: boolean; more?: Record<string, unknown> } = {}) {
	forgetFeatureSwitches();
	forgetNoVideo();
	forgetBlurWomen();
	clearOwnerCache();
	const db = new SqliteD1();
	const video = videoFixture({
		id: ID, isPublic: true, uploadStatus: 'ready', thumbnailUrl: at(CLEAR),
		r2: { status: 'ready', jobId: 'j', rev: CLEAR, access: more.isPublic === false ? 'priv' : 'pub', attempts: 1, queuedAt: 'x', result: { rungs: [] } },
		...(womenBlur ? { womenBlur } : {}), ...more,
	}) as any;
	const env = { videos: new MemoryBucket({ [ID]: video }), global_settings: new MemoryBucket(), SEARCH_DB: db, MEDIA_PUBLIC_HOST: HOST, MEDIA_SIGN_KEY: 'sign-key', bunny_hostname: BUNNY, ENVIRONMENT: 'production' } as any;
	if (indexed) {
		const row = projectVideo(video)!;
		db.db.prepare('INSERT INTO search_videos (id, visible, payload, source_version, indexed_at) VALUES (?, 1, ?, 1, 1)').run(ID, JSON.stringify(row.payload));
	}
	if (on) await writeFeatureSwitch(env, { key: 'blurWomen', enabled: true, expectedVersion: 0, actorId: 'usr_admin1', currentStored: false });
	forgetFeatureSwitches();
	const send = async (body: unknown, opts: { editor?: boolean; env?: unknown } = {}) => {
		const app = new Hono();
		app.use('*', bunnySigningMiddleware);
		app.use('*', blurGuardMiddleware);
		app.get('/', (c) => {
			if (opts.editor) answerMayNameClear(c, clearOf(video as never));
			return c.json(body as never);
		});
		const res = await app.request('/', {}, (opts.env ?? env) as never);
		return { status: res.status, text: await res.text() };
	};
	const answer = async (body: unknown, opts?: Parameters<typeof send>[1]) => JSON.parse((await send(body, opts)).text) as any;
	return { env, video, send, answer };
}

beforeEach(() => forgetFeatureSwitches());

/** One cover in every shape answers use. */
const everywhere = (url: string) => ({
	items: [{ id: ID, title: 'x', thumbnailUrl: url, thumbnailSizes: { hd: url, sd: url } }, { type: 'video', id: ID, video: { id: ID, thumbnailUrl: url } }],
	history: [{ id: 'row-1', videoId: ID, videoThumbnail: url }],
	playlist: { id: OTHER, name: 'p', cover: { videoId: ID, thumbnailUrl: url } },
	player: { poster: url, image: url },
});

describe('the switch is off', () => {
	it('an answer is not changed by a byte, and no record or index is read', async () => {
		const { env, send } = await setup(WOMEN, { on: false });
		let reads = 0;
		const get = env.videos.get.bind(env.videos);
		env.videos.get = (key: string) => (reads++, get(key));
		const body = everywhere(at(CLEAR));
		assert.equal((await send(body)).text, JSON.stringify(body));
		assert.equal(reads, 0);
	});
});

describe('the switch is on', () => {
	it('women blurred: every cover is the blurred version\'s, in every kind of list', async () => {
		const { answer } = await setup(WOMEN);
		assert.deepEqual(await answer(everywhere(at(CLEAR))), everywhere(at(BLURRED.rev)));
	});

	it('not checked yet: the cover with the whole picture blurred', async () => {
		const { answer } = await setup({ of: CLEAR, veil: VEIL });
		assert.deepEqual(await answer(everywhere(at(CLEAR))), everywhere(at(VEIL.rev)));
	});

	it('no woman: the automatic cover stays as it is', async () => {
		const { answer } = await setup({ of: CLEAR, result: 'none' });
		const body = everywhere(at(CLEAR));
		assert.deepEqual(await answer(body), body);
	});

	for (const [name, blur] of [['no record', undefined], ['"no woman" said about another encode', { of: 'dddddddd44444444', result: 'none' }], ['a damaged record', { of: CLEAR, result: 'women', blurred: 'x' }]] as const) {
		it(`${name}: no cover at all`, async () => {
			const { send } = await setup(blur);
			const { text } = await send(everywhere(at(CLEAR)));
			assert.doesNotMatch(text, /media\.qa/);
		});
	}

	it('a new encode whose own blurred version is not there yet: the cover of the one before', async () => {
		const { answer } = await setup({ ...WOMEN, of: 'dddddddd44444444' });
		assert.deepEqual(await answer(everywhere(at(CLEAR))), everywhere(at(BLURRED.rev)));
	});

	it('a cover from an older encode is not shown, also when no woman is in the new one', async () => {
		const { answer } = await setup({ of: CLEAR, result: 'none' });
		assert.equal((await answer({ id: ID, thumbnailUrl: at('eeeeeeee55555555') })).thumbnailUrl, at(CLEAR));
	});

	it('the index is behind: an address of a version it does not know, or no note in it, is settled by the record', async () => {
		const behind = async (record: unknown, indexed: unknown, url: string) => {
			const { env, video, answer } = await setup(indexed);
			await env.videos.put(ID, JSON.stringify({ ...video, womenBlur: record }));
			let reads = 0;
			const get = env.videos.get.bind(env.videos);
			env.videos.get = (key: string) => (reads++, get(key));
			return [(await answer({ id: ID, thumbnailUrl: url })).thumbnailUrl, reads];
		};
		const none = { of: CLEAR, veil: VEIL, result: 'none' };
		assert.deepEqual(await behind(WOMEN, none, at(BLURRED.rev)), [at(BLURRED.rev), 1], 'the blurred cover never becomes the clear one');
		assert.deepEqual(await behind(WOMEN, undefined, at(CLEAR)), [at(BLURRED.rev), 1]);
		assert.deepEqual(await behind(none, undefined, at(CLEAR)), [at(CLEAR), 1]);
		// A page kept from before the check ended names the whole-picture blur: nothing to hide
		assert.deepEqual(await behind(none, none, at(VEIL.rev)), [at(VEIL.rev), 1]);
		assert.deepEqual(await behind(WOMEN, WOMEN, at(CLEAR)), [at(BLURRED.rev), 0], 'the index knows the version: no read');
	});

	it('a picture the creator uploaded, or an imported one, gives way to the video\'s own frame: nobody checked it', async () => {
		for (const [blur, rev] of [[WOMEN, BLURRED.rev], [{ of: CLEAR, result: 'none' }, CLEAR]] as const) {
			const { answer } = await setup(blur);
			for (const url of [`https://${HOST}/pub/thumbs/${ID}/x.jpg`, `https://images.alummahnow.net/thumbnails/${ID}/x.jpg`, 'https://images.alummahnow.net/old.jpg', 'images.alummahnow.net/قديم جدا.jpg']) {
				assert.equal((await answer({ id: ID, thumbnailUrl: url })).thumbnailUrl, at(rev), url);
			}
		}
	});

	it('Bunny\'s frame is replaced too, also under Bunny\'s own id', async () => {
		const { env, answer } = await setup(WOMEN);
		env.SEARCH_DB.db.prepare("INSERT INTO media_provider_refs (provider, ref, video_id, created_at) VALUES ('bunny', ?, ?, 'x')").run(OTHER, ID);
		for (const guid of [ID, OTHER]) {
			assert.equal((await answer({ id: ID, thumbnailUrl: `https://${BUNNY}/${guid}/thumbnail.jpg` })).thumbnailUrl, at(BLURRED.rev), guid);
			assert.equal((await answer({ picture: `https://${BUNNY}/${guid}/thumbnail.jpg?token=t&expires=1` })).picture, at(BLURRED.rev), guid);
		}
		assert.equal((await answer({ id: ID, previewUrl: `https://${BUNNY}/${ID}/preview.webp` })).previewUrl, at(BLURRED.rev, 'preview.webp'));
	});

	it('a private video is not in the index: its record is read, and its cover is signed', async () => {
		const { answer } = await setup({ ...WOMEN, blurred: { ...BLURRED, access: 'priv' } }, { indexed: false, more: { isPublic: false } });
		const { thumbnailUrl } = await answer({ id: ID, thumbnailUrl: `https://${HOST}/priv/-/${ID}/${CLEAR}/thumb.jpg` });
		assert.equal(new URL(thumbnailUrl).host, HOST);
		assert.match(new URL(thumbnailUrl).pathname, new RegExp(`^/priv/[^/-][^/]*/${ID}/${BLURRED.rev}/thumb\\.jpg$`));
	});

	it('pictures of playlists and channels have a check of their own (picture-blur.spec.ts), and their ids are read once', async () => {
		const { env, answer } = await setup(WOMEN);
		let reads = 0;
		const get = env.videos.get.bind(env.videos);
		env.videos.get = (key: string) => (reads++, get(key));
		const body = { playlists: [{ id: OTHER, thumbnailUrl: 'https://images.alummahnow.net/thumbnails/p/x.jpg' }], channel: { id: 'c', avatarUrl: 'https://images.alummahnow.net/a.jpg' } };
		for (let i = 0; i < 2; i++) {
			const { playlists, channel } = await answer(body);
			for (const url of [playlists[0].thumbnailUrl, channel.avatarUrl]) assert.match(url, /\/pub\/pictures\/grey\/picture\.png\?p=\w+$/);
		}
		assert.equal(reads, 1);
	});

	it('index and records both away: no cover rather than a clear one', async () => {
		const { env, send } = await setup(WOMEN);
		const away = { ...env, SEARCH_DB: { prepare: (sql: string) => { if (sql.includes('search_videos')) throw new Error('D1 away'); return env.SEARCH_DB.prepare(sql); } }, videos: { get: async () => { throw new Error('R2 away'); } } };
		const { status, text } = await send(everywhere(at(CLEAR)), { env: away });
		assert.equal(status, 200);
		assert.doesNotMatch(text, /media\.qa/);
	});

	it('an answer that cannot be checked is withheld, and nobody keeps that', async () => {
		const { env } = await setup(WOMEN);
		const app = new Hono();
		app.use('*', blurGuardMiddleware);
		app.get('/', (c) => c.body(`{"thumbnailUrl":"${at(CLEAR)}"`, 200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', ETag: '"a"', 'X-Kept': 'yes' }));
		const res = await app.request('/', {}, env);
		const text = await res.text();
		assert.equal(res.status, 503);
		assert.equal(text.includes(CLEAR), false);
		assert.deepEqual(['cache-control', 'etag', 'x-kept'].map((name) => res.headers.get(name)), ['no-store', null, 'yes']);
	});

	it(`reads at most ${MAX_RECORD_READS} records for one answer; the rest shows no cover`, async () => {
		const { env, answer } = await setup(WOMEN);
		let reads = 0;
		env.videos.get = async () => (reads++, null);
		const ids = Array.from({ length: MAX_RECORD_READS + 20 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
		const out = await answer(ids.map((id) => ({ id, thumbnailUrl: at(CLEAR, 'thumb.jpg', id) })));
		assert.equal(reads, MAX_RECORD_READS);
		assert.ok(out.every((v: any) => !v.thumbnailUrl));
	});

	it('the index\'s own note about the blur never goes out', async () => {
		const { answer } = await setup(WOMEN);
		assert.deepEqual(await answer({ list: [{ id: ID, title: 'x', womenBlur: WOMEN }] }), { list: [{ id: ID, title: 'x' }] });
	});

	it('someone who edits the video gets the stored address, and a stand-in sent back is no new cover', async () => {
		const { answer, video } = await setup(WOMEN);
		assert.equal((await answer({ id: ID, thumbnailUrl: at(CLEAR) }, { editor: true })).thumbnailUrl, at(CLEAR));
		assert.equal(isStandInCover(HOST, video, at(BLURRED.rev)), true);
		assert.equal(isStandInCover(HOST, video, `https://${HOST}/priv/token/${ID}/${BLURRED.rev}/thumb.jpg`), true);
		assert.equal(isStandInCover(HOST, video, at(CLEAR, 'choice_2.jpg')), false);
		assert.equal(isStandInCover(HOST, video, `https://${HOST}/pub/thumbs/${ID}/new.jpg`), false);
	});
});

describe('streams and files of the clear version', () => {
	const signed = (rev: string, file: string) => `https://${HOST}/priv/token.123/${ID}/${rev}/${file}`;
	/** Every way an answer can name the stream */
	const streams = (url: string) => ({ id: ID, playUrl: url, sources: [{ provider: 'r2', src: url }], list: [url], other: { any: url } });
	/** The same after the guard put another stream in it: the player is told what is blurred */
	const swapped = (url: string, state: 'women' | 'all') => ({ ...streams(url), blur: { state } });

	it('a stream becomes the blurred one, wherever it stands: ours, signed or Bunny\'s', async () => {
		const { env, answer } = await setup(WOMEN);
		env.SEARCH_DB.db.prepare("INSERT INTO media_provider_refs (provider, ref, video_id, created_at) VALUES ('bunny', ?, ?, 'x')").run(OTHER, ID);
		for (const url of [at(CLEAR, 'master.m3u8'), signed(CLEAR, 'master.m3u8'), `https://${BUNNY}/${ID}/playlist.m3u8`, `https://${BUNNY}/${OTHER}/playlist.m3u8`, `https://${BUNNY}/bcdn_token=t&expires=1&token_path=%2F${ID}%2F/${ID}/playlist.m3u8`]) {
			assert.deepEqual(await answer(streams(url)), swapped(at(BLURRED.rev, 'master.m3u8'), 'women'), url);
		}
	});

	it('the blurred stream itself is left as it is, signed or not', async () => {
		const { answer } = await setup(WOMEN);
		for (const url of [at(BLURRED.rev, 'master.m3u8'), signed(BLURRED.rev, 'master.m3u8')]) assert.deepEqual(await answer(streams(url)), streams(url));
	});

	it('a private blurred stream is not handed out by a list: only the playback answers sign one', async () => {
		const { send } = await setup({ ...WOMEN, blurred: { ...BLURRED, access: 'priv' } }, { indexed: false, more: { isPublic: false } });
		assert.doesNotMatch((await send(streams(signed(CLEAR, 'master.m3u8')))).text, /media\.qa/);
	});

	it('the MP4, a sound track, one quality, the original and a download have no blurred twin: they are left out', async () => {
		const { send } = await setup(WOMEN);
		for (const url of [at(CLEAR, 'video.mp4'), `pub/${ID}/${CLEAR}/video.mp4`, at(CLEAR, 'a/en/index.m3u8'), at(CLEAR, '720p/index.m3u8'), `https://${BUNNY}/${ID}/original`, `https://${BUNNY}/${ID}/play_720p.mp4`, `https://${HOST}/dl/${ID}/${CLEAR}/name.mp4`]) {
			const { text } = await send({ id: ID, title: 'x', mp4Path: url, contentUrl: url, files: [url, 'kept'] });
			assert.deepEqual(JSON.parse(text), { id: ID, title: 'x', files: ['kept'] }, url);
		}
	});

	it('an address written into a description is cut out of it', async () => {
		const { answer } = await setup(WOMEN);
		const text = (url: string) => `Watch ${url} or https://example.org/pub/a/b/c.mp4 today`;
		assert.equal((await answer({ id: ID, description: text(at(CLEAR, 'video.mp4')) })).description, text(''));
		assert.equal((await answer({ id: ID, description: text(at(CLEAR, 'master.m3u8')) })).description, text(at(BLURRED.rev, 'master.m3u8')));
	});

	it('not checked yet: the stream with the whole picture blurred; no record: none', async () => {
		const veil = await setup({ of: CLEAR, veil: VEIL });
		assert.deepEqual(await veil.answer(streams(at(CLEAR, 'master.m3u8'))), swapped(at(VEIL.rev, 'master.m3u8'), 'all'));
		const none = await setup(undefined);
		assert.doesNotMatch((await none.send(streams(at(CLEAR, 'master.m3u8')))).text, /media\.qa/);
	});

	it('no woman: every file of the checked encode stays, Bunny\'s too; one of an older encode does not', async () => {
		const { answer } = await setup({ of: CLEAR, result: 'none' });
		for (const url of [at(CLEAR, 'master.m3u8'), at(CLEAR, 'video.mp4'), `https://${BUNNY}/${ID}/playlist.m3u8`]) assert.deepEqual(await answer(streams(url)), streams(url));
		assert.equal((await answer({ id: ID, contentUrl: at('eeeeeeee55555555', 'video.mp4') })).contentUrl, undefined);
		assert.equal((await answer({ id: ID, playUrl: at('eeeeeeee55555555', 'master.m3u8') })).playUrl, undefined, 'no clear stream is put in its place');
		// A page kept from before the check ended goes on playing the whole-picture blur
		const kept = await setup({ of: CLEAR, veil: VEIL, result: 'none' });
		assert.deepEqual(await kept.answer(streams(at(VEIL.rev, 'master.m3u8'))), streams(at(VEIL.rev, 'master.m3u8')));
	});

	it('the answer to the switch on the video names the clear version', async () => {
		const { answer } = await setup(WOMEN);
		const body = streams(at(CLEAR, 'master.m3u8'));
		assert.deepEqual(await answer(body, { editor: true }), body);
		// Only that video's: another one named in the same answer stays guarded
		const other = at(CLEAR, 'master.m3u8').replace(ID, OTHER);
		assert.equal((await answer({ ...body, next: { id: OTHER, playUrl: other } }, { editor: true })).next.playUrl, undefined);
	});

	it('every address of a page of search results from the real index', async () => {
		const { env, video, send } = await setup(WOMEN, { more: { r2: { status: 'ready', jobId: 'j', rev: CLEAR, access: 'pub', attempts: 1, queuedAt: 'x', result: { rungs: [], mp4: { file: 'video.mp4', bytes: 1 } } } } });
		const payload = projectVideo(video)!.payload;
		assert.ok(payload.mp4Path?.includes(CLEAR), 'the index does hold the address');
		const items = await sitemapPage(env.SEARCH_DB, 'videos', 0, HOST, {});
		assert.ok(JSON.stringify(items).includes(CLEAR), 'and so would the sitemap');
		const { text } = await send({ results: [{ type: 'video', id: ID, video: payload }], items });
		assert.ok(!text.includes(CLEAR), text);
		assert.ok(text.includes(BLURRED.rev));
	});
});

it('the index carries the decision only for a video that has a record of a check', () => {
	const base = videoFixture({ id: ID, title: 'x', isPublic: true, r2: { status: 'ready', rev: CLEAR, access: 'pub' } });
	assert.ok(!('womenBlur' in projectVideo(base)!.payload));
	assert.deepEqual(projectVideo({ ...base, womenBlur: WOMEN })!.payload.womenBlur, { of: CLEAR, access: 'pub', play: { play: 'blurred', rendition: BLURRED } });
});
