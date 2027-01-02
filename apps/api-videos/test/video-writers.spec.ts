/**
 * The crons write video records too. Each is run whole, as the Worker runs it with the plain env, and what it wrote has
 * to be in the index with its version: what the lists keep of a video is used while its version there stays.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { blurPlay, forgetFeatureSwitches, writeFeatureSwitch, type WomenPlaces } from '@al-ummah/shared-types';
import worker from '../src/index';
import { blurWomenOn, forgetBlurWomen } from '../src/lib/blur-women';
import { caseFor, decideCorrection, readCorrection } from '../src/lib/media/blur-corrections';
import { applyVersionReport, versionWork } from '../src/lib/media/video-blur-make';
import { nextVideo, saveCheck } from '../src/lib/media/video-blur-queue';
import { withSearchSync } from '../src/lib/search/sync';
import { MemoryBucket, MemoryQueue } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const ID = '912859ed-e618-4d04-8438-874a74a251dd';
const realFetch = globalThis.fetch;
beforeEach(() => {
	globalThis.fetch = (async () => new Response('{}')) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

function setup() {
	const db = new SqliteD1();
	const env = {
		videos: new MemoryBucket(), channels: new MemoryBucket(), community_posts: new MemoryBucket(), global_settings: new MemoryBucket(), MEDIA: new MemoryBucket(), MEDIA_PRIVATE: new MemoryBucket(),
		TRANSCODE_QUEUE: new MemoryQueue(), PROCESSING_CHECK_QUEUE: new MemoryQueue(), queue: new MemoryQueue(), SEARCH_DB: db, MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net',
	} as any;
	const waiting: Promise<unknown>[] = [];
	const ctx = { waitUntil: (p: Promise<unknown>) => void waiting.push(p), passThroughOnException() {} };
	const settle = async () => {
		for (let p; (p = waiting.shift()); ) await p.catch(() => undefined);
	};
	return {
		env, db, settle,
		/** A write as a request makes it */
		async put(record: object) {
			await withSearchSync(env, ctx).videos.put(ID, JSON.stringify(record));
			await settle();
		},
		async cron(cron: string) {
			await (worker.scheduled as (c: unknown, e: unknown, x: unknown) => Promise<void>)({ cron, scheduledTime: Date.now() }, env, ctx);
			await settle();
		},
		read: () => JSON.parse(env.videos.store.get(ID)),
		/** When the record was stored, and the version the index has of it */
		versions: () => [env.videos.uploaded.get(ID).getTime(), (db.db.prepare("SELECT source_version AS v FROM content_ownership WHERE kind = 'video' AND id = ?").get(ID) as { v: number }).v],
	};
}

const ENCODE = { jobId: 'encode-1', rev: 'aaaaaaaa11111111', access: 'priv', attempts: 1, queuedAt: 'x' };
const RECORD = { id: ID, userId: 'owner', title: 't', visibility: 'private', isPublic: false, uploadStatus: 'ready', media: { providers: { r2: { status: 'ready' } } } };

describe('a video written by a cron has its new version in the index', () => {
	it('a blur decision that the cron carries out', async () => {
		const s = setup();
		const now = Date.now();
		const { env, db } = s;
		const file = env.MEDIA_PRIVATE.get.bind(env.MEDIA_PRIVATE);
		env.MEDIA_PRIVATE.get = async (key: string) => { const o = await file(key); return o && { ...o, body: await o.text() }; };
		await writeFeatureSwitch(env, { key: 'blurWomen', enabled: true, expectedVersion: 0, actorId: 'usr_admin1', currentStored: false });
		forgetFeatureSwitches();
		forgetBlurWomen();
		await blurWomenOn(env);
		await s.put({
			...RECORD,
			r2: { ...ENCODE, status: 'ready', readyAt: 'x', result: { rungs: [{ name: '360p', width: 640, height: 360, maxrate: 1, bandwidth: 1, bytes: 1, segments: 1 }], objects: 1, bytes: 1, durationSeconds: 60, source: {}, timings: {}, thumbnail: 'thumb.jpg' } },
		});
		await env.SEARCH_DB.prepare('INSERT OR REPLACE INTO search_videos (id, visible, views, created_at, payload) VALUES (?, 1, 0, ?, ?)').bind(ID, now, JSON.stringify({ id: ID })).run();
		db.db.prepare("INSERT OR REPLACE INTO media_jobs (video_id, job_id, status, access, queued_at, updated_at, duration_seconds) VALUES (?, 'encode-1', 'ready', 'priv', 'x', 'x', 60)").run(ID);
		// The check found a woman, and her version was made
		const places: WomenPlaces = { tracks: [{ at: [0, 10_000], box: [[0.1, 0.1, 0.3, 0.9], [0.1, 0.1, 0.3, 0.9]], blur: [true, true] }] };
		await saveCheck(env, (await nextVideo(env, 7000, now))!.jobId, { result: 'women', places }, 60, now);
		const job = env.TRANSCODE_QUEUE.messages.map((m: any) => m.body ?? m).at(-1);
		const work = (await versionWork(env, job, now))!;
		await env.MEDIA_PRIVATE.put(`priv/${ID}/${work.rev}/master.m3u8`, 'blurred');
		await applyVersionReport(env, { videoId: ID, jobId: job.jobId, rev: work.rev, type: 'ready' }, now);
		// An edit later, which the index has
		await s.put({ ...s.read(), title: 'Renamed' });
		const plays = blurPlay(s.read()).play;
		const [before, indexed] = s.versions();
		assert.equal(indexed, before);

		// A person decides that nobody has to be blurred; the record cannot be written right then
		const id = await caseFor(env, 'video', ID, now);
		const put = env.videos.put.bind(env.videos);
		env.videos.put = async () => { throw new Error('storage is busy'); };
		await decideCorrection(env, { id, actorId: 'mod', decision: 'show', version: (await readCorrection(env, id) as any).version }, now);
		env.videos.put = put;
		assert.equal(blurPlay(s.read()).play, plays);
		db.db.prepare("UPDATE blur_cases SET next_at = 0 WHERE apply = 'due'").run();

		await s.cron('* * * * *');
		assert.notEqual(blurPlay(s.read()).play, plays, 'carried out');
		const [stored, row] = s.versions();
		assert.ok(stored! > before!);
		assert.equal(row, stored);
	});

	it('a transcode that got stuck and is queued again', async () => {
		const s = setup();
		const longAgo = new Date(Date.now() - 48 * 3600_000).toISOString();
		await s.put({ ...RECORD, uploadStatus: 'processing', originalStored: true, r2: { ...ENCODE, status: 'queued', queuedAt: longAgo } });
		s.db.db.prepare("INSERT OR REPLACE INTO media_jobs (video_id, job_id, status, access, queued_at, updated_at) VALUES (?, 'encode-1', 'queued', 'priv', ?, ?)").run(ID, longAgo, longAgo);
		const [before] = s.versions();
		await s.cron('*/10 * * * *');
		assert.notEqual(s.read().r2.jobId, 'encode-1', 'queued again');
		const [stored, row] = s.versions();
		assert.ok(stored! > before!);
		assert.equal(row, stored);
	});
});

describe('a request whose connection closes', () => {
	it('the write and its index row are finished, and so is a delete', async () => {
		const { env, db } = setup();
		const kept: Promise<unknown>[] = [];
		const { videos } = withSearchSync(env, { waitUntil: (work: Promise<unknown>) => void kept.push(work) });
		const versions = () => db.db.prepare("SELECT source_version AS v FROM content_ownership WHERE kind = 'video' AND id = ?").all(ID).map((row) => (row as { v: number }).v);
		void videos.put(ID, JSON.stringify({ id: ID, title: 'A lecture', userId: 'u1', channelId: 'c1', isPublic: true, uploadStatus: 'ready' }));
		assert.equal(kept.length, 1, 'handed over before anything was waited for');
		await kept[0];
		assert.deepEqual(versions(), [env.videos.uploaded.get(ID).getTime()]);
		kept.length = 0;
		void videos.delete(ID);
		await kept[0];
		assert.deepEqual(versions(), []);
	});
});
