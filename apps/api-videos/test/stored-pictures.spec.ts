/** The job images.write-anew (lib/media/stored-pictures.ts): pictures that are stored already are written anew where they are. */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { flagAdminJobFailed, retryJob, type JobMessage } from '../src/lib/admin/jobs';
import { ADMIN_JOB_HANDLERS } from '../src/lib/admin/service';
import { STORED_PICTURES_JOB_ID, startStoredPicturesOnce } from '../src/lib/media/stored-pictures';
import { deliverScheduledJobs, MemoryBucket } from './helpers';
import { ascii, gif, has, jpeg, jpegPart, join, png, pngPart } from './pictures';
import { SqliteD1 } from './search-sqlite-d1';

const NOTE = 'a note of the camera';
const noted = () => jpeg(64, 36, { extra: [jpegPart(0xfe, ascii(NOTE))] });
const notedPng = () => png(64, 36, { extra: [pngPart('tEXt', ascii(`Comment\0${NOTE}`))] });
const clean = jpeg(64, 36);

class Bucket {
	files = new Map<string, { bytes: Uint8Array; httpMetadata?: unknown }>();
	puts: string[] = [];
	constructor(files: Record<string, Uint8Array> = {}) {
		for (const [key, bytes] of Object.entries(files)) this.files.set(key, { bytes, httpMetadata: { contentType: 'image/jpeg', cacheControl: 'private' } });
	}
	private etag = (bytes: Uint8Array) => createHash('md5').update(bytes).digest('hex');
	async get(key: string, options?: { range?: { offset: number; length: number } }) {
		const file = this.files.get(key);
		if (!file) return null;
		const bytes = options?.range ? file.bytes.slice(0, options.range.length) : file.bytes;
		return { key, etag: this.etag(file.bytes), httpMetadata: file.httpMetadata, arrayBuffer: async () => Uint8Array.from(bytes).buffer };
	}
	async head(key: string) {
		return this.files.has(key) ? { key } : null;
	}
	async put(key: string, bytes: Uint8Array, options: { onlyIf?: { etagMatches: string }; httpMetadata?: unknown } = {}) {
		const there = this.files.get(key);
		if (options.onlyIf && (!there || this.etag(there.bytes) !== options.onlyIf.etagMatches)) return null;
		this.files.set(key, { bytes: new Uint8Array(bytes), httpMetadata: options.httpMetadata });
		this.puts.push(key);
		return { key };
	}
	async list({ prefix = '', limit = 1000, startAfter = '' }: { prefix?: string; limit?: number; startAfter?: string } = {}) {
		const keys = [...this.files.keys()].filter((key) => key.startsWith(prefix) && key > startAfter).sort();
		return { objects: keys.slice(0, limit).map((key) => ({ key, size: this.files.get(key)!.bytes.length })), truncated: keys.length > limit };
	}
}

const realFetch = globalThis.fetch;
let zone: Map<string, Uint8Array>;
let puts: string[];
let reads: string[];
let purged: string[];
let reported: string[];
/** Called before a file is stored / the caches are emptied; what it throws is the answer */
let onPut: (path: string) => void;
let onPurge: () => Response | void;

beforeEach(() => {
	zone = new Map();
	[puts, reads, purged, reported] = [[], [], [], []];
	onPut = () => undefined;
	onPurge = () => undefined;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input instanceof Request ? input.url : input));
		const text = typeof init?.body === 'string' ? init.body : '';
		if (url.hostname === 'api.cloudflare.com') {
			const answer = onPurge();
			if (!answer) purged.push(...(JSON.parse(text) as { prefixes: string[] }).prefixes);
			return answer ?? Response.json({ success: true });
		}
		if (url.hostname === 'api.bunny.net') return Response.json({});
		if (url.hostname === 'admin.example.test') return reported.push(text), Response.json({ success: true });
		assert.equal(url.hostname, 'storage.bunnycdn.com');
		const path = decodeURIComponent(url.pathname.replace(/^\/zone\/+/, '/'));
		if (init?.method === 'DELETE') return new Response('{}', { status: zone.delete(path) ? 200 : 404 });
		if (init?.method === 'PUT') {
			const bytes = new Uint8Array(await new Response(init.body).arrayBuffer());
			onPut(path);
			zone.set(path, bytes);
			puts.push(path);
			return new Response('{}', { status: 201 });
		}
		if (!path.endsWith('/')) {
			reads.push(path);
			return zone.has(path) ? new Response(Uint8Array.from(zone.get(path)!)) : new Response('', { status: 404 });
		}
		const under = [...zone].filter(([name]) => name.startsWith(path)).map(([name, bytes]) => [name.slice(path.length), bytes.length] as const);
		const folders = new Set(under.filter(([name]) => name.includes('/')).map(([name]) => name.split('/')[0]!));
		return Response.json([...under.filter(([name]) => !name.includes('/')).map(([ObjectName, Length]) => ({ ObjectName, Length, IsDirectory: false })), ...[...folders].map((ObjectName) => ({ ObjectName, Length: 0, IsDirectory: true }))]);
	}) as typeof fetch;
});
afterEach(() => void (globalThis.fetch = realFetch));

function setup(over: Record<string, unknown> = {}) {
	const db = new SqliteD1();
	const pending: { body: unknown; attempts: number }[] = [];
	const env = {
		SEARCH_DB: db,
		ADMIN_JOBS_QUEUE: { send: async (body: unknown) => void pending.push({ body, attempts: 1 }) },
		videos: new MemoryBucket({ vid1: { id: 'vid1' } }),
		MEDIA: new Bucket(),
		MEDIA_PRIVATE: new Bucket(),
		MEDIA_PUBLIC_HOST: 'media.alummahnow.net',
		MEDIA_CDN_API_TOKEN: 'synthetic',
		BUNNY_API_KEY: 'synthetic',
		ENVIRONMENT: 'production',
		ZONE: 'zone',
		image_storage_key: 'k',
		ERRORS_INGEST_URL: 'https://admin.example.test/internal/errors',
		INTERNAL_API_KEY: 'synthetic',
		...over,
	};
	/** Delivers what is queued, `steps` deliveries at most */
	const drain = async (steps = 200) => {
		while (pending.length && steps-- > 0) {
			const { body, attempts } = pending.shift()!;
			let again = false;
			const message: JobMessage = { body, attempts, ack: () => undefined, retry: () => void (again = true) };
			await deliverScheduledJobs({ messages: [message] }, env as never, ADMIN_JOB_HANDLERS, async (failed, error) => void flagAdminJobFailed(env, failed, error));
			if (again && attempts <= 5) pending.push({ body, attempts: attempts + 1 });
		}
	};
	const job = async () => {
		const row = (await db.prepare('SELECT status, result, last_error AS error FROM admin_jobs WHERE id = ?').bind(STORED_PICTURES_JOB_ID).first<{ status: string; result: string; error: string | null }>())!;
		return { ...row, result: JSON.parse(row.result ?? 'null') };
	};
	const owner = (path: string, kind = 'post_image') => db.prepare("INSERT INTO image_owners (path, kind, owner_id, channel_id, created_at) VALUES (?, ?, 'usr_a', 'ch1', '2026-12-01T00:00:00.000+00:00')").bind(path, kind).run();
	const start = () => startStoredPicturesOnce(env as never);
	return { env, db, pending, drain, job, owner, start };
}

describe('pictures that are stored already', () => {
	it('each one is written anew at its own address, wherever it is, and its caches are emptied', async () => {
		const t = setup();
		const paths = ['/a_avatar.jpeg', '/thumbnails/vid1/a.jpg', '/thumbnails/vid2/b.png', '/community-posts/ch1/c.jpg', '/channel-design/ch1/d.jpg'];
		for (const path of paths) zone.set(path, path.endsWith('png') ? notedPng() : noted());
		zone.set('/b_cover.jpg', clean).set('/thumbnails/vid1/z.gif', gif());
		t.env.MEDIA = new Bucket({ 'pub/thumbs/vid1/e.jpg': noted(), 'pub/pictures/0000000000000001/picture.jpg': noted(), 'pub/vid1/r1/thumb.jpg': noted() });
		t.env.MEDIA_PRIVATE = new Bucket({ 'priv/pictures/0000000000000002/clear.jpg': noted(), 'studio/usr_a/assets/0123456789abcdef': noted(), 'studio/usr_a/assets/1123456789abcdef': ascii('....ftypisom a video'), 'studio/usr_a/assets.json': ascii('{}') });
		for (const [path, clear, shown] of [['/x_avatar.jpg', '0000000000000009', '0000000000000001'], ['/y_avatar.jpg', '0000000000000002', null]]) {
			await t.db.prepare("INSERT INTO picture_blur (path, clear, clear_rev, ext, shown_rev, shown_ext, created_at, updated_at) VALUES (?, 'private', ?, 'jpg', ?, 'jpg', 1, 1)").bind(path, clear, shown).run();
		}
		await t.start();
		await t.drain();
		assert.deepEqual({ ...(await t.job()) }, { status: 'succeeded', error: null, result: { checked: 11, written: 9, left: 0 } });
		assert.deepEqual([...puts].sort(), [...paths].sort());
		for (const [path, bytes] of zone) assert.equal(has(bytes, NOTE), false, path);
		assert.deepEqual(t.env.MEDIA.puts, ['pub/thumbs/vid1/e.jpg', 'pub/pictures/0000000000000001/picture.jpg']);
		assert.deepEqual(t.env.MEDIA_PRIVATE.puts, ['priv/pictures/0000000000000002/clear.jpg', 'studio/usr_a/assets/0123456789abcdef']);
		assert.deepEqual(t.env.MEDIA.files.get('pub/thumbs/vid1/e.jpg'), { bytes: new Uint8Array(clean), httpMetadata: { contentType: 'image/jpeg', cacheControl: 'private' } });
		assert.deepEqual([...purged].sort(), [...paths.map((path) => `images.alummahnow.net${path}`), ...t.env.MEDIA.puts.map((key) => `media.alummahnow.net/${key}`)].sort());
	});

	it('only the files of this environment', async () => {
		const t = setup({ ENVIRONMENT: 'qa', IMAGE_FOLDER: 'qa' });
		for (const path of ['/a_avatar.jpg', '/env/qa/a_avatar.jpg', '/env/qa/thumbnails/vid1/a.jpg', '/env/stage/a_avatar.jpg']) zone.set(path, noted());
		await t.start();
		await t.drain();
		assert.deepEqual(puts, ['/env/qa/a_avatar.jpg', '/env/qa/thumbnails/vid1/a.jpg']);
		const production = setup();
		await production.start();
		await production.drain();
		assert.deepEqual(puts.slice(2), ['/a_avatar.jpg']);
	});

	it('goes on where it stopped, and is queued once', async () => {
		const t = setup();
		for (let i = 0; i < 150; i++) zone.set(`/${String(i).padStart(3, '0')}_avatar.jpg`, i % 3 ? clean : noted());
		const started = await Promise.all([1, 2, 3].map(t.start));
		assert.ok(started.some(Boolean));
		assert.equal(t.pending.length, 1);
		await t.drain(3);
		const { checked, written } = (await t.job()).result;
		assert.ok(checked > 0 && checked < 150 && written > 0, 'how far it is can be seen');
		await t.drain();
		assert.deepEqual((await t.job()).result, { checked: 150, written: 50, left: 0 });
		// Once to look, and once more to write
		assert.equal(reads.length, 200);
		assert.equal(await t.start(), null);
		await t.db.prepare('DELETE FROM admin_jobs').run();
		assert.equal(await t.start(), null, 'finished jobs are deleted after a while');
	});

	it('caches that were not emptied are emptied by the next try, though the files are written by then', async () => {
		const t = setup();
		zone.set('/a_avatar.jpg', noted());
		let refusals = 2;
		onPurge = () => (refusals-- > 0 ? new Response('{}', { status: 429 }) : undefined);
		await t.start();
		await t.drain();
		assert.equal((await t.job()).status, 'succeeded');
		assert.deepEqual(puts, ['/a_avatar.jpg']);
		assert.deepEqual(purged, ['images.alummahnow.net/a_avatar.jpg']);
	});

	it('a file that is deleted while it is written does not come back', async () => {
		const t = setup();
		const paths = ['/community-posts/ch1/a.jpg', '/thumbnails/vid1/a.jpg', '/b_avatar.jpg', '/c_avatar.jpg'];
		for (const path of paths) zone.set(path, noted()), await t.owner(path);
		await t.db.prepare("INSERT INTO picture_blur (path, clear, clear_rev, ext, created_at, updated_at) VALUES ('/b_avatar.jpg', 'public', '0000000000000001', 'jpg', 1, 1)").run();
		onPut = (path) => {
			if (path === paths[0]) void t.db.prepare('DELETE FROM image_owners WHERE path = ?').bind(path).run();
			if (path === paths[1]) t.env.videos.store.delete('vid1');
			if (path === paths[2]) void t.db.prepare("UPDATE picture_blur SET clear = 'private' WHERE path = ?").bind(path).run();
		};
		t.env.MEDIA_PRIVATE = new Bucket({ 'priv/pictures/0000000000000001/clear.jpg': clean });
		await t.start();
		await t.drain();
		assert.equal((await t.job()).status, 'succeeded');
		assert.equal(puts.length, 4);
		assert.deepEqual([...zone.keys()], ['/c_avatar.jpg']);
	});

	it('what an open case is about stays as it is, and so does a file that is about to go', async () => {
		const t = setup();
		const paths = ['/community-posts/ch1/a.jpg', '/thumbnails/vid1/a.jpg', '/b_avatar.jpg'];
		for (const path of paths) zone.set(path, noted());
		const open = (id: string, kind: string, target: string, params: object) => t.db.prepare("INSERT INTO admin_jobs (id, kind, target_kind, target_id, params, status, attempts, actor_id, created_at, updated_at) VALUES (?, 'csam.contain', ?, ?, ?, 'failed', 1, 'usr_s', '2026-12-01', '2026-12-01')").bind(id, kind, target, JSON.stringify(params)).run();
		await open('j1', 'channel', 'ch9', { resolution: { imagePath: paths[0] } });
		await open('j2', 'video', 'vid1', {});
		await t.db.prepare("INSERT INTO picture_blur (path, clear, clear_rev, ext, created_at, updated_at) VALUES ('/b_avatar.jpg', 'private', '0000000000000001', 'jpg', 1, 1)").run();
		await t.start();
		await t.drain();
		assert.deepEqual(puts, []);
		assert.deepEqual((await t.job()).result, { checked: 3, written: 0, left: 3 });
	});

	it("so do a brand kit's pictures while its owner has an open case, and a picture nobody can be named for", async () => {
		const t = setup();
		t.env.MEDIA_PRIVATE = new Bucket({ 'priv/pictures/0000000000000002/clear.jpg': noted(), 'studio/auth0_a/assets/0123456789abcdef': noted(), 'studio/usr_b/assets/0123456789abcdef': noted() });
		await t.db.prepare("INSERT INTO admin_jobs (id, kind, target_kind, target_id, params, status, attempts, actor_id, created_at, updated_at) VALUES ('j1', 'csam.contain', 'user', 'auth0|a', '{}', 'failed', 1, 'usr_s', '2026-12-01', '2026-12-01')").run();
		await t.start();
		await t.drain();
		assert.deepEqual(t.env.MEDIA_PRIVATE.puts, ['studio/usr_b/assets/0123456789abcdef']);
		assert.deepEqual((await t.job()).result, { checked: 3, written: 1, left: 2 });
	});

	it('waits while a job that deletes images is at work', async () => {
		const t = setup();
		zone.set('/a_avatar.jpg', noted());
		await t.db.prepare("INSERT INTO admin_jobs (id, kind, target_kind, target_id, params, status, attempts, actor_id, created_at, updated_at) VALUES ('j1', 'video.purge', 'video', 'v', '{}', 'running', 1, 'usr_s', '2026-12-01', '2026-12-01')").run();
		await t.start();
		await t.drain(5);
		assert.deepEqual(puts, []);
		await t.db.prepare("UPDATE admin_jobs SET status = 'succeeded' WHERE id = 'j1'").run();
		await t.drain();
		assert.deepEqual(puts, ['/a_avatar.jpg']);
		assert.equal((await t.job()).status, 'succeeded');
	});

	it('what is no picture stays, is named on the Errors page once, and Retry begins again', async () => {
		const t = setup();
		zone.set('/a_avatar.jpg', noted()).set('/b_avatar.jpg', ascii('no picture at all')).set('/c_avatar.jpg', noted());
		await t.start();
		await t.drain();
		const failed = await t.job();
		assert.equal(failed.status, 'failed');
		assert.match(failed.error!, /^1 stored pictures were left as they are\. .*\/b_avatar\.jpg$/);
		assert.deepEqual(failed.result, { checked: 3, written: 2, left: 1 });
		assert.equal(has(zone.get('/b_avatar.jpg')!, 'no picture'), true);
		assert.equal(reads.length, 5, 'the tries after the first do not read everything again');
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(reported.filter((text) => text.includes(STORED_PICTURES_JOB_ID)).length, 1);
		assert.equal(await t.start(), null);
		zone.set('/b_avatar.jpg', join(clean));
		await retryJob(t.env as never, STORED_PICTURES_JOB_ID);
		await t.drain();
		assert.deepEqual({ ...(await t.job()) }, { status: 'succeeded', error: null, result: { checked: 3, written: 0, left: 0 } });
	});
});
