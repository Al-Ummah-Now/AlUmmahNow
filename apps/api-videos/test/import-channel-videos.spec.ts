/**
 * What the import app compares a folder with (lib/admin/channelVideos.ts): every video of a channel, whichever way it was
 * uploaded, and the hashes of the first and last MiB of kept originals.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { originalManifestKey, originalPartKey, type AdminImportChannelVideo, type AdminImportEdgeHashes } from '@al-ummah/shared-types';
import adminInternalRouter from '../src/routers/admin.router';
import { completeOriginal } from '../src/lib/media/originals';
import { EDGE_HASHES_STEP, sourceFileOf } from '../src/lib/admin/channelVideos';
import { publicVideoFields } from '../src/lib/transformations';
import { applyPlan, planSync } from '../src/lib/processing/sync';
import { markUploadComplete } from '../src/lib/uploads/lifecycle';
import { drainJobs, JobsQueue, MemoryBucket } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const ADMIN = 'usr_' + 'a'.repeat(32);
const OTHER_ADMIN = 'usr_' + 'd'.repeat(32);
const MIB = 1024 * 1024;
const hash = (c: string) => c.repeat(64);
const sha = (...parts: Uint8Array[]) => { const h = createHash('sha256'); for (const part of parts) h.update(part); return h.digest('hex'); };
const bytesOf = (size: number, seed: number) => Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 8) * 7 + seed) & 255);

/** Originals with ranged reads; counts the bytes that were read. */
class Originals {
	store = new Map<string, Uint8Array>();
	read = 0;
	/** Keys that fail to read this many more times */
	failing = new Map<string, number>();
	async get(key: string, options?: { range?: { offset: number; length: number } }) {
		const left = this.failing.get(key) ?? 0;
		if (left) { this.failing.set(key, left - 1); throw new Error('unreadable'); }
		const all = this.store.get(key);
		if (!all) return null;
		const body = options?.range ? all.slice(options.range.offset, options.range.offset + options.range.length) : all;
		if (options?.range) this.read += body.byteLength;
		return { arrayBuffer: async () => body.buffer, json: async () => JSON.parse(new TextDecoder().decode(body)) };
	}
	async list({ prefix }: { prefix: string }) {
		return { objects: [...this.store].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => ({ key, size: value.byteLength, uploaded: new Date(key.includes('up2') ? 2 : 1) })), truncated: false };
	}
}

function world() {
	const env = { videos: new MemoryBucket(), channels: new MemoryBucket(), global_settings: new MemoryBucket(), SEARCH_DB: new SqliteD1(), ADMIN_JOBS_QUEUE: new JobsQueue(), MEDIA_ORIGINALS: new Originals() };
	const app = new Hono();
	app.route('/internal/admin', adminInternalRouter as never);
	const call = (path: string, body?: unknown, actor = ADMIN) => app.request(`/internal/admin/import/channels/${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'X-Admin-Actor': actor, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, env as never);
	const result = async <T>(res: Response) => { assert.equal(res.status, 200, await res.clone().text()); return ((await res.json()) as { result: T }).result; };
	return {
		env,
		call,
		channel: (id: string) => env.channels.put(id, JSON.stringify({ id, userId: 'usr_owner' })),
		/** With a size: as every upload since the size that arrived is kept; `uploadedBytes: undefined` is one from before. */
		async video(id: string, record: Record<string, unknown> = {}) {
			const v = { id, channelId: 'c1', title: `Title ${id}`, uploadStatus: 'ready', ...(record.fileSize ? { uploadedBytes: record.fileSize } : {}), ...record };
			await env.videos.put(id, JSON.stringify(v));
			env.SEARCH_DB.db.prepare("INSERT INTO content_ownership (kind, id, channel_id, is_deleted) VALUES ('video', ?, ?, ?)").run(id, v.channelId, v.isDeleted ? 1 : 0);
		},
		/** An original in parts of these sizes, as completeOriginal leaves it. */
		async original(id: string, uploadId: string, file: Uint8Array, partSize = file.byteLength) {
			for (let at = 0; at < file.byteLength; at += partSize) env.MEDIA_ORIGINALS.store.set(originalPartKey(id, uploadId, at), file.slice(at, at + partSize));
			const parts = Math.ceil(file.byteLength / partSize);
			env.MEDIA_ORIGINALS.store.set(originalManifestKey(id), new TextEncoder().encode(JSON.stringify({ uploadId, size: file.byteLength, parts, completedAt: 'x' })));
			env.SEARCH_DB.db.prepare('INSERT OR REPLACE INTO media_originals (video_id, upload_id, bytes, parts, completed_at) VALUES (?, ?, ?, ?, ?)').run(id, uploadId, file.byteLength, parts, 'x');
		},
		videos: async (query = '') => result<{ videos: AdminImportChannelVideo[]; next: string | null }>(await call(`c1/videos${query}`)),
		ask: async (videoIds: string[], actor = ADMIN) => (await result<AdminImportEdgeHashes>(await call('c1/edge-hashes', { videoIds }, actor))).videos,
		jobs: () => env.SEARCH_DB.db.prepare("SELECT status, params FROM admin_jobs WHERE kind = 'import.edge-hashes'").all() as { status: string; params: string }[],
	};
}

describe('the videos of a channel, to compare a folder with', () => {
	it('lists every kind of upload with what is known of its file', async () => {
		const w = world();
		await w.channel('c1');
		await w.video('a-import', { fileSize: 10, sourceSha256: hash('a'), duration: 61, sourceFile: { name: 'Lesson 1.mp4', size: 10, edgeHash: hash('b') } });
		await w.video('b-bulk', { fileSize: 20, originalFilename: 'folder/clip.mov' });
		await w.video('c-youtube', { fileSize: 30 });
		w.env.SEARCH_DB.db.prepare("INSERT INTO yt_import_items (id, import_id, channel_id, yt_video_id, title, yt_visibility, match_json, video_id, updated_at) VALUES ('i', 'imp', 'c1', 'yt', 'T', 'public', ?, 'c-youtube', 'x')").run(JSON.stringify({ fileName: 'Takeout/videos/Talk.mp4', size: 30 }));
		await w.video('d-checked', { fileSize: 40, uploadRound: 2 });
		await w.video('e-replaced', { fileSize: 50, uploadRound: 3, sourceFile: { name: 'old.mp4', size: 49, edgeHash: hash('c') } });
		for (const [id, round] of [['d-checked', '2'], ['e-replaced', '2']]) w.env.SEARCH_DB.db.prepare("INSERT INTO duplicate_evidence (video_id, channel_id, source_revision, input_revision, evidence_revision, content_hash, evidence_json, indexed_at) VALUES (?, 'c1', ?, '', '', ?, '{}', 'x')").run(id, round, hash('d'));
		await w.video('f-no-size', {});
		await w.original('g-original', 'up', bytesOf(64, 1));
		await w.video('g-original', {});
		await w.video('h-needs', { fileSize: 60, uploadStatus: 'failed', processingIssue: { kind: 'needs_reupload' } });
		await w.video('i-unfinished', { fileSize: 70, uploadStatus: 'uploading' });
		assert.deepEqual(await w.videos(), {
			next: null,
			videos: [
				{ videoId: 'a-import', video: 'there', fileSize: 10, fileName: 'Lesson 1.mp4', edgeHash: hash('b'), sha256: hash('a'), durationSeconds: 61 },
				{ videoId: 'b-bulk', video: 'there', fileSize: 20, fileName: 'clip.mov' },
				{ videoId: 'c-youtube', video: 'there', fileSize: 30, fileName: 'Talk.mp4' },
				{ videoId: 'd-checked', video: 'there', fileSize: 40, sha256: hash('d') },
				{ videoId: 'e-replaced', video: 'there', fileSize: 50 },
				{ videoId: 'f-no-size', video: 'there', title: 'Title f-no-size' },
				{ videoId: 'g-original', video: 'there', fileSize: 64, hasOriginal: true },
				{ videoId: 'h-needs', video: 'needs_file', fileSize: 60 },
				{ videoId: 'i-unfinished', video: 'unfinished', fileSize: 70 },
			],
		});
	});

	it('pages through all of them, without deleted ones and those of other channels, by an index', async () => {
		const w = world();
		await w.channel('c1');
		for (const id of ['v1', 'v2', 'v3', 'v4', 'v5']) await w.video(id, { fileSize: 1 });
		await w.video('v2b', { isDeleted: true });
		await w.video('v3b', { channelId: 'c2' });
		// The index still says c1: the record decides
		await w.video('v6', { fileSize: 1 });
		await w.env.videos.put('v6', JSON.stringify({ id: 'v6', channelId: 'c2' }));
		w.env.SEARCH_DB.trace = [];
		const ids: string[] = [];
		let after: string | null = '';
		let pages = 0;
		while (after !== null) {
			const page: Awaited<ReturnType<typeof w.videos>> = await w.videos(`?limit=2${after ? `&after=${after}` : ''}`);
			ids.push(...page.videos.map((v) => v.videoId));
			after = page.next;
			pages++;
		}
		assert.deepEqual(ids, ['v1', 'v2', 'v3', 'v4', 'v5']);
		assert.equal(pages, 3);
		for (const query of w.env.SEARCH_DB.trace!) for (const line of w.env.SEARCH_DB.plan(query)) assert.ok(!/^SCAN (?!json_each|value)/.test(line), `${query.sql}: ${line}`);
	});

	it('says unknown for a record it cannot read, and refuses what is not the contract’s', async () => {
		const w = world();
		await w.channel('c1');
		await w.video('v1', { fileSize: 1 });
		await w.video('v2', { fileSize: 2 });
		const get = w.env.videos.get.bind(w.env.videos);
		w.env.videos.get = async (key: string) => { if (key.includes('v1')) throw new Error('R2 down'); return get(key); };
		assert.deepEqual((await w.videos()).videos, [{ videoId: 'v1', video: 'unknown' }, { videoId: 'v2', video: 'there', fileSize: 2 }]);
		for (const query of ['?limit=0', '?limit=101', '?after=a%2Fb']) assert.equal((await w.call(`c1/videos${query}`)).status, 400, query);
		assert.equal((await w.call('none/videos')).status, 404);
		assert.equal((await w.call('none/edge-hashes', { videoIds: ['v1'] })).status, 404);
		for (const body of [{}, { videoIds: [] }, { videoIds: ['a/b'] }, { videoIds: Array.from({ length: 101 }, (_, i) => `v${i}`) }]) assert.equal((await w.call('c1/edge-hashes', body)).status, 400);
	});

	it('keeps the uploaded file’s size, name and hash when Bunny has encoded the video', async () => {
		const w = world();
		await w.channel('c1');
		await w.video('v1', { userId: 'usr_owner', uploadStatus: 'uploading', fileSize: 1000, uploadedBytes: undefined, sourceFile: { name: 'one.mp4', size: 1000, edgeHash: hash('a') } });
		const record = async () => JSON.parse(await (await w.env.videos.get('v1'))!.text());
		await markUploadComplete({ ...w.env, queue: { send: async () => {} } } as never, { videoId: 'v1', userId: 'usr_owner', fileSize: 1000 });
		const video = await record();
		applyPlan(video, planSync(video, { guid: 'v1', status: 4, encodeProgress: 100, availableResolutions: '360p,720p', length: 34, storageSize: 51_901_807, thumbnailFileName: 'thumbnail.jpg' } as never, { host: 'cdn.example', now: new Date() }));
		assert.deepEqual([video.uploadStatus, video.fileSize, video.uploadedBytes], ['ready', 1000, 1000]);
		await w.env.videos.put('v1', JSON.stringify(video));
		assert.deepEqual((await w.videos()).videos, [{ videoId: 'v1', video: 'there', fileSize: 1000, fileName: 'one.mp4', edgeHash: hash('a'), durationSeconds: 34 }]);
	});

	it('an older video whose size became what Bunny stores: the true size where it was written down, else none', async () => {
		const w = world();
		await w.channel('c1');
		const old = { fileSize: 51_901_807, uploadedBytes: undefined, duration: 34 };
		await w.video('a-print', { ...old, sourceFile: { name: 'one.mp4', size: 1000, edgeHash: hash('a') } });
		await w.video('b-original', old);
		await w.original('b-original', 'up', bytesOf(64, 1));
		// Deleted after its days: its row still says how large the file was
		await w.video('c-original-gone', { ...old, originalFilename: 'clip.mov' });
		await w.original('c-original-gone', 'up', bytesOf(65, 1));
		w.env.SEARCH_DB.db.exec("UPDATE media_originals SET deleted_at = 'x' WHERE video_id = 'c-original-gone'");
		await w.video('d-copied-later', old);
		await w.original('d-copied-later', 'bf-run', bytesOf(66, 1));
		w.env.SEARCH_DB.db.exec("UPDATE media_originals SET keep = 'backfill' WHERE video_id = 'd-copied-later'");
		await w.video('e-nothing', { ...old, originalFilename: 'talk.mp4' });
		await w.video('f-new-file', { ...old, uploadRound: 1, sourceFile: { name: 'old.mp4', size: 1000, edgeHash: hash('b') } });
		assert.deepEqual((await w.videos()).videos, [
			{ videoId: 'a-print', video: 'there', fileSize: 1000, fileName: 'one.mp4', edgeHash: hash('a'), durationSeconds: 34 },
			{ videoId: 'b-original', video: 'there', fileSize: 64, durationSeconds: 34, hasOriginal: true },
			{ videoId: 'c-original-gone', video: 'there', fileSize: 65, fileName: 'clip.mov', durationSeconds: 34 },
			{ videoId: 'd-copied-later', video: 'there', durationSeconds: 34, title: 'Title d-copied-later' },
			{ videoId: 'e-nothing', video: 'there', fileName: 'talk.mp4', durationSeconds: 34, title: 'Title e-nothing' },
			{ videoId: 'f-new-file', video: 'there', durationSeconds: 34, title: 'Title f-new-file' },
		]);
	});

	it('never shows viewers what an upload said about its file', () => {
		assert.ok(!('uploadedBytes' in publicVideoFields({ id: 'v', uploadedBytes: 5 } as never)));
		assert.ok(!('sourceFile' in publicVideoFields({ id: 'v', sourceFile: { name: 'x.mp4', size: 1 } })));
	});

	it('keeps a client’s fingerprint, not one the server made up', () => {
		const print = { name: 'C:\\talks\\one.mp4', size: 5, lastModified: 1762700000000, hash: hash('e') };
		assert.deepEqual(sourceFileOf(print), { sourceFile: { name: 'one.mp4', size: 5, edgeHash: hash('e') } });
		assert.deepEqual(sourceFileOf(print, 'a/two.mp4').sourceFile?.name, 'two.mp4');
		assert.deepEqual(sourceFileOf({ ...print, lastModified: 0 }), {});
		assert.deepEqual(sourceFileOf(undefined), {});
	});
});

describe('hashes of kept originals', () => {
	it('reads the first and last MiB across parts once, or all of a small file', async () => {
		const w = world();
		await w.channel('c1');
		const big = bytesOf(5 * MIB + 123, 3);
		const small = bytesOf(MIB + 5, 4);
		await w.video('big', { fileSize: big.byteLength });
		await w.original('big', 'up1', big, 700_001);
		await w.video('small', { fileSize: small.byteLength });
		await w.original('small', 'up2', small);
		assert.deepEqual(await w.ask(['small', 'big']), [{ videoId: 'big', state: 'pending' }, { videoId: 'small', state: 'pending' }]);
		assert.deepEqual((await w.ask(['big', 'small'])).map((v) => v.state), ['pending', 'pending']);
		assert.equal(w.jobs().length, 1);
		await drainJobs(w.env as never);
		const edges = { big: sha(big.slice(0, MIB), big.slice(-MIB)), small: sha(small) };
		assert.deepEqual(await w.ask(['big', 'small']), [{ videoId: 'big', state: 'known', edgeHash: edges.big }, { videoId: 'small', state: 'known', edgeHash: edges.small }]);
		assert.equal(w.env.MEDIA_ORIGINALS.read, 2 * MIB + small.byteLength);
		assert.deepEqual((await w.videos()).videos.map((v) => [v.edgeHash, v.hasOriginal]), [[edges.big, undefined], [edges.small, undefined]]);
		// Another admin gets what is there already
		assert.equal((await w.ask(['big'], OTHER_ADMIN))[0].state, 'known');
		assert.equal(w.jobs().length, 1);
	});

	it('works only on the channel’s own videos, and only where the original is the file', async () => {
		const w = world();
		await w.channel('c1');
		const file = bytesOf(100, 5);
		await w.video('mine', { fileSize: 100 });
		await w.video('theirs', { channelId: 'c2', fileSize: 100 });
		await w.video('gone', { isDeleted: true, fileSize: 100 });
		await w.video('encoded', { fileSize: 999 });
		await w.video('removed', { fileSize: 100 });
		await w.video('without', { fileSize: 100 });
		for (const id of ['mine', 'theirs', 'gone', 'encoded', 'removed']) await w.original(id, `up-${id}`, file);
		w.env.SEARCH_DB.db.exec("UPDATE media_originals SET deleted_at = 'x' WHERE video_id = 'removed'; UPDATE media_originals SET edge_hash = '" + hash('f') + "' WHERE video_id = 'theirs'");
		const all = ['mine', 'theirs', 'gone', 'encoded', 'removed', 'without', 'nothing'];
		assert.deepEqual(Object.fromEntries((await w.ask(all)).map((v) => [v.videoId, v.state])), { mine: 'pending', theirs: 'none', gone: 'none', encoded: 'none', removed: 'none', without: 'none', nothing: 'none' });
		assert.deepEqual(JSON.parse(w.jobs()[0].params).videoIds, ['mine']);
		await drainJobs(w.env as never);
		assert.equal(w.env.MEDIA_ORIGINALS.read, 100);
		assert.equal((await w.ask(['theirs']))[0].state, 'none');
		assert.equal(w.jobs().length, 1);
	});

	it('goes on past an original it cannot read, tries that one again, and ends', async () => {
		const w = world();
		await w.channel('c1');
		const ids = Array.from({ length: EDGE_HASHES_STEP + 3 }, (_, i) => `v${String(i).padStart(2, '0')}`);
		for (const [i, id] of ids.entries()) {
			await w.video(id, { fileSize: 50 });
			await w.original(id, 'up', bytesOf(50, i));
		}
		// Storage fails for one a while (each read is tried a few times), and one has lost its bytes
		w.env.MEDIA_ORIGINALS.failing.set(originalPartKey('v03', 'up', 0), 5);
		w.env.MEDIA_ORIGINALS.store.delete(originalPartKey('v05', 'up', 0));
		await w.ask(ids);
		await drainJobs(w.env as never);
		const states = await w.ask(ids);
		assert.deepEqual(states.filter((v) => v.state !== 'known'), [{ videoId: 'v05', state: 'none' }]);
		assert.equal(w.env.MEDIA_ORIGINALS.read, 50 * (ids.length - 1));
		assert.equal(w.jobs()[0].status, 'succeeded');
	});

	it('a new file of the video starts without a hash; the same upload keeps it', async () => {
		const w = world();
		await w.channel('c1');
		const first = bytesOf(80, 1);
		const second = bytesOf(90, 2);
		await w.video('v1', { fileSize: 80 });
		await w.original('v1', 'up1', first);
		await w.ask(['v1']);
		await drainJobs(w.env as never);
		const edge = () => (w.env.SEARCH_DB.db.prepare("SELECT edge_hash FROM media_originals WHERE video_id = 'v1'").get() as { edge_hash: string | null }).edge_hash;
		assert.equal(edge(), sha(first));
		const env = { ...w.env, MEDIA_ORIGINALS: Object.assign(w.env.MEDIA_ORIGINALS, { put: async (key: string, value: string) => void w.env.MEDIA_ORIGINALS.store.set(key, new TextEncoder().encode(value)), delete: async (keys: string | string[]) => { for (const key of [keys].flat()) w.env.MEDIA_ORIGINALS.store.delete(key); } }) };
		await completeOriginal(env as never, 'v1', 80, 'up1');
		assert.equal(edge(), sha(first));
		env.MEDIA_ORIGINALS.store.set(originalPartKey('v1', 'up2', 0), second);
		await completeOriginal(env as never, 'v1', 90, 'up2');
		assert.equal(edge(), null);
		await w.env.videos.put('v1', JSON.stringify({ id: 'v1', channelId: 'c1', fileSize: 90 }));
		assert.equal((await w.ask(['v1']))[0].state, 'pending');
		await drainJobs(w.env as never);
		assert.deepEqual(await w.ask(['v1']), [{ videoId: 'v1', state: 'known', edgeHash: sha(second) }]);
	});
});
