/**
 * "Make missing MP4s (most viewed first)" (lib/media/mp4-missing.ts): a super admin's run that queues the
 * remux-only job for every public video without its MP4, most viewed first; safe to start twice; each
 * video claimed once per window (shared with X's stream and Retry); outcomes recorded from the job events,
 * failures linked to their Errors item, a successful Retry moving a video from failed to done.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MP4_MISSING_RUN_PREFIX, mp4NeedsActionKey } from '@al-ummah/shared-types';
import { applyMp4Event, clearDeliverySettingsCache, retryMp4 } from '../src/lib/media/r2-delivery';
import { claimMp4Remux, handleMp4MissingMessage, isMp4MissingMessage, MP4_CLAIM_WINDOW_MS, MP4_MISSING_STALE_MS, readMp4Missing, startMp4Missing } from '../src/lib/media/mp4-missing';
import { queueXStreamRemux } from '../src/lib/media/x-stream';
import { MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const REV = 'abcdefgh12345678';
const MP4 = { file: 'video.mp4', rung: '480p', width: 854, height: 480, bytes: 5 };
const rung = (name: string, width: number, height: number) => ({ name, width, height, maxrate: 1, bandwidth: 1, bytes: 1, segments: 1 });
const r2 = (mp4?: typeof MP4) => ({
	status: 'ready', jobId: 'j', rev: REV, access: 'pub', attempts: 1, queuedAt: 'x',
	result: { rungs: [rung('360p', 640, 360), rung('480p', 854, 480)], objects: 1, bytes: 1, durationSeconds: 60, source: {}, timings: {}, thumbnail: 'thumb.jpg', ...(mp4 ? { mp4 } : {}) },
});
const NOW = new Date(Date.UTC(2026, 11, 15, 15));

class Queue {
	sent: Array<{ body: any; options?: { delaySeconds?: number } }> = [];
	async send(body: unknown, options?: { delaySeconds?: number }) {
		this.sent.push({ body, options });
	}
}

const video = (id: string, over: Record<string, unknown> = {}) =>
	videoFixture({ id, title: `Title ${id}`, userId: 'usr_creator', channelId: 'ch1', uploadStatus: 'ready', isPublic: true, r2: r2(), bunnyRemoved: true, ...over });

async function setup(rows: Array<[id: string, views: number, video: unknown]>) {
	clearDeliverySettingsCache();
	const db = new SqliteD1();
	let rowid = 0;
	for (const [id, views] of rows) {
		await db.prepare("INSERT INTO media_jobs (video_id, job_id, status, access, attempts, queued_at, updated_at) VALUES (?, 'j', 'ready', 'pub', 1, 't', 't')").bind(id).run();
		db.db.prepare("INSERT INTO search_videos (rowid, id, visible, views, payload) VALUES (?, ?, 1, ?, '{}')").run(++rowid, id, views);
	}
	return {
		videos: new MemoryBucket(Object.fromEntries(rows.filter((r) => r[2]).map(([id, , v]) => [id, v]))),
		global_settings: new MemoryBucket(),
		SEARCH_DB: db,
		TRANSCODE_QUEUE: new Queue(),
		PROCESSING_CHECK_QUEUE: new Queue(),
		MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net',
	} as Record<string, any>;
}

function message(body: unknown, attempts = 1) {
	const m = { body, attempts, acked: false, retried: undefined as undefined | { delaySeconds?: number }, ack() { m.acked = true; }, retry(o?: { delaySeconds?: number }) { m.retried = o ?? {}; } };
	return m;
}

/** Runs every page the run queues, in order. */
async function drain(env: Record<string, any>) {
	for (let i = 0; i < env.PROCESSING_CHECK_QUEUE.sent.length; i++) {
		const m = message(env.PROCESSING_CHECK_QUEUE.sent[i].body);
		await handleMp4MissingMessage(env as never, m, NOW);
		assert.equal(m.acked, true, `page ${i} acked`);
	}
}

describe('Make missing MP4s (most viewed first)', () => {
	it('queues the remux of each public video without its MP4, most viewed first, and counts the rest', async () => {
		const env = await setup([['low', 3, video('low')], ['high', 300, video('high')], ['done', 900, video('done', { r2: r2(MP4) })], ['raw', 50, video('raw', { r2: undefined, bunnyRemoved: false })], ['gone', 10, null]]);
		const { started, run } = await startMp4Missing(env as never, 'admin-1', NOW);
		assert.equal(started, true);
		assert.ok(run.runId.startsWith(MP4_MISSING_RUN_PREFIX));
		assert.equal(isMp4MissingMessage(env.PROCESSING_CHECK_QUEUE.sent[0].body), true);
		await drain(env);
		assert.deepEqual(env.TRANSCODE_QUEUE.sent.map((s: any) => s.body.videoId), ['high', 'low']);
		assert.equal(env.TRANSCODE_QUEUE.sent[1].options?.delaySeconds, 30, 'jobs spaced out');
		const read = await readMp4Missing(env as never);
		assert.equal(read?.status, 'done');
		assert.deepEqual(read?.counts, { scanned: 5, queued: 2, alreadyQueued: 0, hasMp4: 1, skipped: 2 });
		assert.deepEqual(read?.outcomes, { done: 0, failed: 0, pending: 2 });
	});

	it('is safe to press twice: a running run is returned and nothing is queued again', async () => {
		const env = await setup([['a', 1, video('a')]]);
		const first = await startMp4Missing(env as never, 'admin-1', NOW);
		const second = await startMp4Missing(env as never, 'admin-2', new Date(NOW.getTime() + 60_000));
		assert.equal(second.started, false);
		assert.equal(second.run.runId, first.run.runId);
		assert.equal(env.PROCESSING_CHECK_QUEUE.sent.length, 1);
		// A redelivered page queues no second job
		await drain(env);
		await handleMp4MissingMessage(env as never, message(env.PROCESSING_CHECK_QUEUE.sent[0].body), NOW);
		assert.equal(env.TRANSCODE_QUEUE.sent.length, 1);
		// A run that died (no page for longer than the stale window) may be started again
		const stuck = await setup([['a', 1, video('a')]]);
		await startMp4Missing(stuck as never, 'admin-1', NOW);
		assert.equal((await startMp4Missing(stuck as never, 'admin-1', new Date(NOW.getTime() + MP4_MISSING_STALE_MS + 1))).started, true);
	});

	it('a second run within the claim window queues nothing twice; nor after X asked for the video', async () => {
		const env = await setup([['a', 2, video('a')], ['b', 1, video('b')]]);
		assert.equal(await queueXStreamRemux(env as never, env.videos.read('b'), NOW), true);
		await startMp4Missing(env as never, 'admin-1', NOW);
		await drain(env);
		const again = new Date(NOW.getTime() + MP4_MISSING_STALE_MS + 1);
		await startMp4Missing(env as never, 'admin-1', again);
		for (let i = 1; i < env.PROCESSING_CHECK_QUEUE.sent.length; i++) await handleMp4MissingMessage(env as never, message(env.PROCESSING_CHECK_QUEUE.sent[i].body), again);
		assert.deepEqual(env.TRANSCODE_QUEUE.sent.map((s: any) => s.body.videoId), ['b', 'a'], 'X queued b, the first run a; the second run nothing');
		assert.deepEqual((await readMp4Missing(env as never))?.counts.alreadyQueued, 2);
		// Past the window it may be claimed again
		const later = await claimMp4Remux(env as never, env.videos.read('a'), `${MP4_MISSING_RUN_PREFIX}x`, new Date(NOW.getTime() + MP4_CLAIM_WINDOW_MS + 1));
		assert.ok(later.job);
	});

	it('records outcomes from the job events; a failure links its Errors item, and a successful Retry moves it to done', async () => {
		const env = await setup([['ok', 2, video('ok')], ['bad', 1, video('bad')]]);
		await startMp4Missing(env as never, 'admin-1', NOW);
		await drain(env);
		const job = (id: string) => env.TRANSCODE_QUEUE.sent.find((s: any) => s.body.videoId === id).body;
		await applyMp4Event(env as never, { videoId: 'ok', jobId: job('ok').jobId, rev: REV, access: 'pub', type: 'ready', at: NOW.toISOString(), mp4: MP4 });
		await applyMp4Event(env as never, { videoId: 'bad', jobId: job('bad').jobId, rev: REV, access: 'pub', type: 'failed', at: NOW.toISOString(), error: 'ffmpeg exit 1' });
		let read = await readMp4Missing(env as never);
		assert.deepEqual(read?.outcomes, { done: 1, failed: 1, pending: 0 });
		assert.deepEqual(read?.failures?.map((f) => [f.videoId, f.title, f.errorKey]), [['bad', 'Title bad', mp4NeedsActionKey('bad')]]);
		// A stale event (another job) records nothing
		await applyMp4Event(env as never, { videoId: 'bad', jobId: 'someone-else', rev: REV, access: 'pub', type: 'failed', at: NOW.toISOString() });
		assert.equal((await readMp4Missing(env as never))?.outcomes?.failed, 1);
		// Retry from the Errors page: queued even inside the claim window, and its success counts for the run
		const retried = await retryMp4(env as never, 'bad', undefined, new Date(NOW.getTime() + 60_000));
		assert.equal(retried.queued, true);
		await applyMp4Event(env as never, { videoId: 'bad', jobId: retried.jobId!, rev: REV, access: 'pub', type: 'ready', at: NOW.toISOString(), mp4: MP4 });
		read = await readMp4Missing(env as never);
		assert.deepEqual(read?.outcomes, { done: 2, failed: 0, pending: 0 });
		assert.deepEqual(read?.failures, []);
	});

	it('the first page waits for its run; a page of another run is dropped; a failing page retries with backoff', async () => {
		const env = await setup([['a', 1, video('a')]]);
		const early = message({ kind: 'mp4-missing', runId: `${MP4_MISSING_RUN_PREFIX}none00000`, page: 0, cursor: null });
		await handleMp4MissingMessage(env as never, early, NOW);
		assert.deepEqual(early.retried, { delaySeconds: 5 });
		const stray = message({ kind: 'mp4-missing', runId: `${MP4_MISSING_RUN_PREFIX}none00000`, page: 0, cursor: null }, 4);
		await handleMp4MissingMessage(env as never, stray, NOW);
		assert.equal(stray.acked, true);
		await startMp4Missing(env as never, 'admin-1', NOW);
		const broken = { ...env, TRANSCODE_QUEUE: { send: async () => { throw new Error('queue down'); } } };
		const m = message(env.PROCESSING_CHECK_QUEUE.sent[0].body, 2);
		await handleMp4MissingMessage(broken as never, m, NOW);
		assert.deepEqual(m.retried, { delaySeconds: 60 });
		// The claim was released: the retried page queues the video after all
		await handleMp4MissingMessage(env as never, message(env.PROCESSING_CHECK_QUEUE.sent[0].body, 3), NOW);
		assert.deepEqual(env.TRANSCODE_QUEUE.sent.map((s: any) => s.body.videoId), ['a']);
		assert.equal(isMp4MissingMessage({ kind: 'mp4-missing', runId: 'x', page: 0, cursor: null }), false);
	});
});
